# Building & Distribution

## Windows development and public shortcuts

`Jenny (Dev)` runs `scripts/dev/launch-jenny-dev.bat` from the current checkout.
It refreshes changed Node dependencies, runs `start.js` (which refreshes the
preload bundle when needed), and uses the checkout's `.venv/Scripts/python.exe`
to run current sidecar source. It does not launch the public unpacked executable
or require an installer rebuild for source changes.

In a terminal window the launcher prints a readable console instead of the raw
diagnostic JSON: one row per entry, consecutive repeats folded into a count,
DEBUG and a short list of quiet events hidden, a rule per chat turn, warnings
and errors always whole. `JENNY_DEV_CONSOLE=verbose` shows the hidden entries,
`JENNY_DEV_CONSOLE=raw` prints the JSON lines, and `JENNY_DEV_CONSOLE_HIDE`
takes a comma-separated list of extra event prefixes to hide. Piped output and
`npm run dev:agent` always get the JSON lines; `logs/shell.log` is unaffected.
The formatter lives in `scripts/dev/dev-console-formatter.js`.

Development and public Jenny share the user's existing chats and settings. Close
the other instance before starting Dev; a busy profile produces a clear startup
message. The Dev launcher never performs process cleanup automatically.
Unpackaged startup maintains only `Jenny (Dev).lnk`; packaged startup maintains
`Jenny.lnk`, pointing directly at its public executable.

## Packaging Flow (Sidecar + Electron)

### Purpose
- Build a verified sidecar artifact at `build/sidecar/sidecar(.exe)`.
- Package Electron with sidecar resources copied into `resources/sidecar`.
- Verify packaged runtime resolves and trusts the packaged sidecar artifact.

### Local Workflow
Use Node 22.23.2+ on 22.x or Node 24.19.0+ on 24.x with npm 10+. Other Node
majors are intentionally rejected before dependency installation.

1. Install the locked build backend and sidecar packaging dependencies:
   - `.\.venv\Scripts\python -m pip install --require-hashes --only-binary=:all: -r requirements-build-lock.txt`
   - `.\.venv\Scripts\python -m pip install --require-hashes -r requirements-lock.txt`
   - `.\.venv\Scripts\python -m pip install --no-build-isolation --no-deps -e .`
   - `.\.venv\Scripts\python -m pip check`
2. Build and verify the offline Windows managed-Python bundle:
   - `.\.venv\Scripts\python scripts\build-python-runtime-bundle.py`
   - `.\.venv\Scripts\python scripts\checks\check_python_runtime_bundle.py`
3. Build and package the unpacked desktop app:
   - `npm run pack:dir`
   - The pack command rebuilds the sidecar artifact before Electron Builder, so
     a missing or stale `build/sidecar` directory cannot silently produce an
     incomplete package.
4. Run full packaged-flow smoke:
   - `npm run release:smoke`
5. For a W1-A release candidate, run the redaction-safe packaged model probe and
   the attachment store-reopen probe (a service contract run from source, not a
   packaged restart) serially:
   - `npm run test:live-local-evidence -- --phase packaged --packaged-sidecar dist\win-unpacked\resources\sidecar\sidecar.exe --output artifacts\release-evidence\w1-a\packaged-sidecar.json`
   - `npm run test:packaged-attachment-rehydration -- --output artifacts\release-evidence\w1-a\packaged-rehydration.json`
   - These do not replace the visible packaged composer/relaunch rows in
     `MANUAL_TEST_MATRIX.md`.
6. Record the candidate evidence:
   - update or attach the fields required by [Release Provenance and Evidence](#release-provenance-and-evidence)

### GitHub Stage Workflow
1. Create the trimmed GitHub-ready source stage:
   - `npm run stage:github`
   - or `python scripts/packaging/create_github_stage.py`
2. Review the staged copy in the sibling `jenny-github-stage` directory printed by the command.
3. Confirm the stage excludes dependencies, archives, local state, and generated analysis artifacts before publishing.
4. If you intentionally need to replace a different non-empty target directory, rerun with:
   - `python scripts/packaging/create_github_stage.py --force`

### CI Workflow
1. Install locked Python dependencies for the sidecar artifact profile:
   - `python -m pip install --require-hashes --only-binary=:all: -r requirements-build-lock.txt`
   - `python -m pip install --require-hashes -r requirements-lock.txt`
   - `python -m pip install --no-build-isolation --no-deps -e .`
   - `python -m pip check`
2. Populate and validate the managed-Python runtime resources on the Windows release leg:
   - `python scripts/build-python-runtime-bundle.py`
   - `python scripts/checks/check_python_runtime_bundle.py`
3. Build and package the unpacked desktop app:
   - `npm run pack:dir`
   - The pack command rebuilds the sidecar artifact before Electron Builder.
4. Run packaged-flow smoke:
   - `npm run release:smoke`

### Signing And Updates
- Windows release builds are configured for an NSIS installer, Authenticode
  SHA-256 signing, and GitHub Releases publishing in `electron-builder.yml`.
- CI must provision signing secrets through Electron Builder environment
  variables, never through committed certificate paths:
  - `WIN_CSC_LINK` or `CSC_LINK`
  - `WIN_CSC_KEY_PASSWORD` or `CSC_KEY_PASSWORD`
- Azure Artifact Signing is the preferred Windows route and needs no
  certificate file; see "Signing (upgrade path)" below. It is opt-in in CI
  through `scripts/packaging/windows_signing.py`, never in
  `electron-builder.yml` itself.
- `electron-builder.yml` intentionally omits `certificateFile` and
  `certificatePassword` so local unsigned smoke builds can pass without a
  developer certificate.
- Local unsigned smoke builds should continue to pass `--publish never`; release
  jobs publish only after the packaged-flow smoke succeeds.
- Emit the sidecar SBOM before publishing a release artifact:
  - `npm run sbom:sidecar`
- The runtime updater uses `electron-updater` and `latest.yml` SHA512 metadata.
  The release body also carries a SHA256 audit manifest generated with the
  maintainer tooling in `scripts/release/` (present in the private source
  repository and excluded from the public export stage):
  - `python scripts/release/append_sha_manifest.py dist\*.exe dist\*.yml`
- Release versions are cut with the same maintainer tooling:
  - `python scripts/release/cut_release.py <version>`
  This mutates app-version sources only and does not bump sidecar API or schema
  versions.
- Release policy checks:
  - `python scripts/checks/check_release_metadata.py`
  - `python scripts/checks/check_release_manifest_block.py --require-assets`
  - `python scripts/checks/check_release_version_policy.py`
- Release provenance, signing/notarization state, rollback/reinstall decisions,
  and SBOM/dependency-audit expectations are owned by
  [Release Provenance and Evidence](#release-provenance-and-evidence).

### Uninstall packaging

- `npm run build:preload` builds both `preload.bundle.js` and the narrow
  `uninstall-preload.bundle.js`; source preloads remain excluded from the asar.
- `npm run build:sketch` builds the sketch-block drawing bundles from
  `vendor/sketchy` (record: `vendor/sketchy/JENNY_VENDORING.md`).
  `sketch-frame.bundle.js` ships through the root `*.js` glob;
  `sketch-core.bundle.cjs` is for Node tests and never ships. Both are
  gitignored, rebuilt on a dev launch when their inputs change, and built by
  every `pack:`/`release:` script. The release policy check refuses a
  workflow job that runs electron-builder without building them first.
- Windows NSIS includes `build/installer.nsh`. Updates bypass the assistant,
  silent uninstall preserves data, and only fixed exit codes authorize residual
  profile cleanup.
- The macOS DMG includes `Uninstall Jenny.command` beside the app. Drag-to-Trash
  remains app-only because macOS exposes no reliable removal hook.
- Source distributions include all clone wrappers and `scripts/uninstall.js`.
  Packaging/static tests pin these inclusions; the installed Windows matrix and
  macOS DMG helper remain owner-run release gates.

See [Uninstall and Data Recovery](operations/UNINSTALL_AND_DATA_RECOVERY.md) for ownership
and failure semantics.

### File associations ("Open with Jenny")

Jenny is listed in the system "Open with" menu for text, Markdown and code files and is never made the
default app (row 137, plan `docs/plans/OPEN_WITH_JENNY_2026-11-12.md`).

- **Windows:** `build/installer.nsh` `customInstall` writes, in HKCU only, the ProgID `Jenny.File`, one
  REG_NONE `OpenWithProgids` value per extension, `Applications\Jenny.exe\SupportedTypes`, and a
  `Software\Jenny\Capabilities` entry registered under `RegisteredApplications` (Settings > Default apps).
  The command is `"Jenny.exe" -- "%1"`. `RemoveJennyOpenWith` undoes it on every real uninstall; an
  update keeps it. The extension list lives once, in the `JennyOpenWithTypes` macro.
- **macOS:** `mac.fileAssociations`, one `Editor` document type with `rank: Alternate` and the same list.
- **Linux:** `linux.mimeTypes`, which becomes the `.desktop` `MimeType=` line.

Never add `fileAssociations` at the top level or under `win:`: electron-builder's NSIS association macro
writes the `.<ext>` default value, which can make Jenny the default app.

### Command-line tool packaging

- Inputs: `build/cli/jenny.cmd` (CRLF) and `build/cli/jenny` (POSIX `sh`) are
  copied by `extraResources` from `build/cli` to `resources/bin` on Windows,
  macOS and Linux; `files` includes `cli/**/*` so the CLI ships inside
  `app.asar`; `asarUnpack` lists `services/host/profile_lock.py` because the
  POSIX profile lock hands it to an external Python; `build/afterPack.js` sets
  mode 755 on `resources/bin/jenny` (Linux fails closed, macOS best effort).
- Mechanism: the shim runs the installed Jenny executable with
  `ELECTRON_RUN_AS_NODE=1 --no-deprecation` on `resources/app.asar/cli/main.js`,
  so Electron's bundled Node runs the CLI and its exit code is forwarded. The
  shim lives in `resources/bin` because Windows prefers `Jenny.EXE` over a
  `.CMD` of the same name in one directory.
- Windows console input: `Jenny.exe` is a GUI-subsystem executable, so the CLI
  process gets no stdin handle; Electron attaches it to the parent console for
  stdout and stderr only. `cli/console-input.js` opens `\\.\CONIN$` for a
  prompt-less run on a terminal so the interactive loop works without a second
  executable. The shim must never set `ELECTRON_NO_ATTACH_CONSOLE`. Decision
  and probes: `docs/plans/CLI_WINDOWS_CONSOLE_LAUNCHER.md`.
- Verification: `tests/release-compat/test_cli_packaging.js` in
  `npm run test:dist` pins the builder inputs and shim texts;
  `tests/electron-builder-cli-require-graph.test.js` proves every module the
  CLI reaches is inside the `files` globs. The packaged check is owner-run:
  `npm run pack:dir`, then `dist\win-unpacked\resources\bin\jenny.cmd -V` and
  `... doctor --json`.
- No fuse may disable `RunAsNode` (`ELECTRON_RUN_AS_NODE`): every installed CLI
  depends on it (accepted trade-off until a standalone launcher or Rust CLI replaces
  the `ELECTRON_RUN_AS_NODE=1` shim; tracked in `docs/plans/field-notes/debt-register.md`).
  Packaged builds disable Node options and inspector arguments, require the application
  ASAR and request embedded integrity verification (checked on Windows by
  `scripts/packaging/verify-windows-package.js`). The macOS app and helpers retain JIT
  support without DYLD injection or a library-validation exemption.

See [Jenny CLI](operations/JENNY_CLI.md) for the installed paths and limits.

### Manual Release Review

After automated packaging smoke passes for a release candidate, run the manual
release checklist in `MANUAL_TEST_MATRIX.md`. It covers
packaged runtime UX, local-model readiness, speech/device checks, performance
baseline interpretation, and visual UI smoke states that automated tests do not
fully exercise.
Copy the completed evidence fields into `RELEASE_NOTES.md` or the release
evidence bundle so they are preserved with the candidate.

### Reproducibility Notes
- `requirements-build-lock.txt` owns the exact pip/setuptools/wheel backend,
  and `requirements-lock.txt` owns the sidecar artifact runtime. Artifact
  installs use `--no-build-isolation`, so pip cannot resolve an untracked
  backend in a temporary build environment.
- `requirements-python-runtime-lock.txt` is the complete hash-locked
  CPython 3.13 Windows x64 wheel closure used by `python_execute`.
- `config/python-runtime-bundle-lock.json` pins CPython 3.13.14's official
  embeddable ZIP and SHA-256
  `90b4e5b9898b72d744650524bff92377c367f44bd5fbd09e3148656c080ad907`.
- Generated interpreter and wheel files live under `vendor/python-embed/`
  and `vendor/python-runtime-wheels/`; only their `.gitignore` sentinels are
  tracked. `pack:*` and `release:windows` fail before Electron Builder when
  either tree, its manifest, a lock fingerprint, or a file checksum drifts.
- The Windows embeddable distribution omits `venv` and `ensurepip` by design.
  The managed runtime copies the verified distribution into its user-owned
  staging root and bootstraps pip only from the verified bundled wheel.
- macOS packages continue to include their native sidecar artifact but do not
  include the Windows-only CPython bundle.

Linux bundle: `config/python-runtime-bundle-lock.linux-x64.json` pins the
python-build-standalone `20260901` release artifact
`cpython-3.13.15+20260901-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz`
(SHA-256 `8a689a077337bea6d1c4bc0b7df1d52fcaa28f5f67e50df8bf417c1e3f9d8874`,
34.8 MB) for glibc >= 2.17. Build it with
`python scripts/build-python-runtime-bundle.py --contract config/python-runtime-bundle-lock.linux-x64.json`;
the checker selects this contract by default on Linux. Both bundles use the one
universal `requirements-python-runtime-lock.txt`, whose markers are evaluated
for the contract platform (`tzdata` is Windows-only). At first use, the bundle
is copied into the runtime root Electron configures — `<userData>/python-runtime`,
i.e. `~/.config/jenny/python-runtime` on Linux (`~/.companion/python-runtime`
only when the sidecar runs without Electron) — because AppImage mount paths
change on every launch. It adds about 94 MB
extracted (1,385 files) to the Linux packages after the contract `exclude` list
drops the `python`/`python3` alias copies of the 31 MB statically linked
interpreter, the unversioned `libpython3.13.so` alias, `include/`, and `share/`.
Without those exclusions, materializing symlinks as copies would make the
extracted tree about 194 MB.

### Sidecar media site

The optional image, OCR and dictation (onnx-asr) dependencies ship as a platform-specific
`vendor/sidecar-media-site/` directory, packaged at
`resources/sidecar-media-site/`. They stay outside the PyInstaller onefile
sidecar because onefile would re-extract more than 200 MB of optional packages
for every launch and every builtin-MCP child process. Build the directory on
the target platform with:

- Windows: `python scripts/packaging/build_media_site.py --platform win_amd64`
- Linux x64: `python scripts/packaging/build_media_site.py --platform manylinux_2_28_x86_64`
- macOS arm64: `python scripts/packaging/build_media_site.py --platform macosx_11_0_arm64`

Each platform name stands for the wheel tags it accepts: Linux also takes
`manylinux_2_17`/`manylinux2014` x86_64 wheels, and macOS also takes
`macosx_14_0_arm64` and `macosx_10_9_universal2` wheels. onnxruntime 1.30
publishes its Apple Silicon wheel only for macOS 14, so on an older Mac
RapidOCR and dictation stay off while Pillow and numpy still load.

Every packaging job in `release.yml` and `ci-linux-package.yml` builds the
site, runs `check_media_site.py` on it, and runs it again on the packaged
copy under `resources/sidecar-media-site/` after electron-builder, which
only warns when the folder is missing. `check_release_version_policy.py`
refuses a packaging job without the build and the check. Before 1.12.1 the
public installers shipped without the site, so they refused image
attachments and had no RapidOCR or dictation.

onnx-asr is a pure-Python wheel over the site's onnxruntime; the dictation
speech model is not packaged (Settings > Dictation downloads it into the user
profile against pinned SHA-256 hashes, see `services/dictation-model-manifest.js`).

`antlr4-python3-runtime` (needed by omegaconf) is published only as a source
archive; the builder hash-verifies that archive against the lock, builds it into
a wheel locally, and installs everything from the verified wheelhouse. Verify it
before packaging with
`python scripts/checks/check_media_site.py`. Regenerate its universal hash lock
with the command recorded in `requirements-media-site.in`:
`uv pip compile --universal --python-version 3.11 --generate-hashes --override requirements-media-site-overrides.txt -o requirements-media-site-lock.txt requirements-media-site.in`.
For frozen-build testing, `JENNY_SIDECAR_MEDIA_SITE_DIR` can point the sidecar
at a hand-built site directory. Review `NOTICE` before distributing a build.

PyMuPDF (AGPL-3.0) is not in the media site or the frozen sidecar. Users opt
in to it as the PDF reading add-on (Settings › Tools), which installs the wheel
pinned per platform in `config/pdf-addon-manifest.json` (hash lock
`requirements-pdf-addon-lock.txt`, recorded from `requirements-pdf-addon.in`).
`check_media_site.py` fails if a `pymupdf/` or `fitz/` directory appears in the
site, and `build_sidecar_artifact.py` excludes both modules. A development venv
with the `media` extra keeps PyMuPDF for local PDF reads.

- Regenerate the sidecar artifact lock with uv 0.11.19 from the repository root:
  `uv pip compile --universal --python-version 3.11 --generate-hashes --extra packaging --no-emit-package setuptools -o requirements-lock.txt pyproject.toml`.
  The lock is universal for win_amd64, macOS arm64, and manylinux, with
  `sys_platform` markers on platform-only wheels and every wheel/sdist hash.
  `setuptools` is intentionally not emitted because the hashed build lock installs
  it first. uv reuses the pins and the hash lists of an existing output file, so to
  refresh hashes without upgrading, delete the file and pin the current versions
  through a constraints file (`-c`); to upgrade, delete the file and recompile.
  Restore the commented header block above uv's own header by hand after
  regenerating, then prove the result with hash-verified downloads
  (`pip download --require-hashes --only-binary=:all: --no-deps --platform <tag> ...`)
  for the manylinux x86_64 and macOS arm64 wheel tags before committing.
- `scripts/packaging/build_sidecar_artifact.py` always writes outputs to:
  - artifact: `build/sidecar/sidecar(.exe)`
  - manifest: `build/sidecar/manifest.json`
  - on Windows (`--layout onedir`, the default there): the runtime folder
    `build/sidecar/sidecar-runtime/`, which the launcher needs beside it. The
    manifest then carries `layout`, `runtime_dir`, `runtime_files` and
    `runtime_sha256`; the app checks the folder against them on every launch.
    macOS and Linux build one self-unpacking file (`--layout onefile`).
  The manifest records all three lock hashes, the managed-runtime bundle
  contract hash, and `build_isolation: false`.
- The sidecar artifact build intentionally excludes optional dev-only ML/audio stacks
  such as `torch`, `transformers`, and `faster_whisper` unless a future packaging
  plan explicitly bundles those features. This keeps CI packaging smoke focused on
  the local-first sidecar runtime instead of sweeping installed development extras.
- `openpyxl==3.1.5` and `defusedxml==0.7.1` (the default-off `spreadsheet_inspect`
  tool) are base dependencies, so they are part of `requirements-lock.txt` and of the
  packaged sidecar; the `spreadsheet` extra only restates them for standalone installs.
- Packaging command timeouts terminate their child process trees so interrupted
  smoke runs do not leave PyInstaller, electron-builder, or packaged-app children
  running in the workspace.
- Set `SOURCE_DATE_EPOCH` in local/CI environments for stable manifest timestamp metadata:
  - PowerShell: `$env:SOURCE_DATE_EPOCH = "1735689600"`
- The packaged launch resolver trusts sidecar binaries only when:
  - `resources/sidecar/manifest.json` is present,
  - `manifest.api_version` matches runtime `SIDECAR_API_VERSION`,
  - the artifact name/platform and `manifest.sha256` match the packaged file, and
  - the preflight probe reports the expected API version.
  The source-aware packaging smoke additionally checks `manifest.git_commit` against the checkout; `--allow-stale-source` explicitly bypasses that smoke freshness comparison. Installed runtime does not compare against a Git checkout.
- Packaged builds resolve the sidecar through `services/backend/packaged-sidecar-launch.js` and fail closed when the packaged artifact is missing, untrusted, or not runnable. Packaged apps do not silently fall back to `python -m sidecar`.
- `python -m sidecar` remains the canonical development launch path and the packaging/bootstrap probe target.
- `scripts/packaging/smoke_packaged_flow.py` now validates packaged source freshness, records Windows signing status when `signtool` is available, runs a direct packaged-sidecar `initialize` probe that requires core built-in tools to register, launches the unpacked packaged app, clears `ELECTRON_RUN_AS_NODE` for the packaged app process, uses a temporary request/output-file handshake for smoke automation, waits for renderer-ready plus completed backend startup, and requires `launchSource == "packaged-binary"` before the smoke passes.
- At runtime, packaged launch performs a preflight `--version` probe before the
  main process adopts the packaged sidecar command.
- Assistant reply TTS audio remains runtime-generated app data under the managed
  attachment store; packaging does not prebundle `.wav` reply assets.
- `llama_server_extract/` is local-only developer tooling by default. It is
  ignored by git and is not shipped by `electron-builder.yml`. Promoting it to a
  bundled runtime asset requires a provenance manifest with source URL, version,
  hashes, update policy, and explicit `electron-builder.yml` wiring.

### Native launcher (Windows)
`jenny-launch.exe` is a small program that the sidecar starts commands, git
calls and test-runner helpers through on Windows. It is built from the Rust
crate in `native/jenny-launch/` by `scripts/packaging/build_native_launcher.py`
(`npm run build:launcher`), which needs `cargo` on the build machine. The script
copies the result to `build/sidecar/jenny-launch.exe` and writes
`build/sidecar/jenny-launch.manifest.json` with the hash, the toolchain versions
and the crates it was built from. `electron-builder.yml` ships the whole
`build/sidecar/` directory, so the launcher lands in `resources/sidecar/`. The
script runs after the sidecar build because that build can clear the directory.
It skips itself on other operating systems, and `--allow-missing-toolchain`
makes a missing `cargo` a skip instead of an error.

A build without the launcher still works: the sidecar falls back to its Python
child. Setting `JENNY_ENABLE_NATIVE_LAUNCHER=0` turns the launcher off and uses
that Python child even when the launcher is present.

### Team bridge (all platforms)
`jenny-team-bridge` is the Rust program that carries the team server's
connections (see `docs/plans/TEAM_MEMBERSHIP_SPEC.md`). It is built from the
crate in `native/jenny-team-bridge/` by `scripts/packaging/build_team_bridge.py`
(`npm run build:team-bridge`), which needs `cargo` from Rust 1.91 or newer on the
build machine. Unlike the launcher it builds on Windows, macOS and Linux, and a
missing `cargo` is an error. The script deletes the previous binary, builds with
`--locked`, checks that `--version` prints `jenny-team-bridge protocol 1` (on
Windows it also checks that the C runtime is linked in), copies the result to
`build/sidecar/jenny-team-bridge` (`.exe` on Windows) and writes
`build/sidecar/jenny-team-bridge.manifest.json` with the hash, the toolchain
versions and the crates it was built from. `electron-builder.yml` ships the
whole `build/sidecar/` directory, so it lands in `resources/sidecar/`, and
`build/afterPack.js` sets its executable bit on macOS and Linux. The `pack:*`
scripts and the release workflows run it after the sidecar build, which can
clear the directory. The release workflows pin one Rust toolchain for all three
systems; the Linux build installs it with rustup inside the Ubuntu 22.04
container.
The headless team host image (`Dockerfile.team`) copies this Linux binary in
rather than building it: see `docs/operations/team-host-docker.md`.

### Window helper (all platforms)
`jenny-computer` is the Rust program the window and run features of rows 196 and
197 use to list windows, report their geometry, start and stop the runs it
owns and capture a window (the contract is `native/jenny-computer/PROTOCOL.md`).
It is built from the crate in `native/jenny-computer/` by
`scripts/packaging/build_computer_helper.py` (`npm run build:computer-helper`),
which needs `cargo` from Rust 1.91 or newer on the build machine. It builds on
Windows, macOS and Linux, and a missing `cargo` is an error. Only Windows gets a
working helper: on macOS and Linux it builds with no Windows dependency and
answers "not available" to every request (its `hello` reports `available: false`).
The script follows the team bridge's steps: it deletes the previous binary, builds
with `--locked`, checks that `--version` prints `jenny-computer protocol 1` (on
Windows it also checks that the C runtime is linked in), copies the result to
`build/sidecar/jenny-computer` (`.exe` on Windows) and writes
`build/sidecar/jenny-computer.manifest.json` with the hash, the toolchain versions
and the crates it was built from. `electron-builder.yml` ships the whole
`build/sidecar/` directory, so it lands in `resources/sidecar/`.
`services/computer-helper/helper-binary.js` finds it there in a packaged app (or in
`build/sidecar/` in a checkout), and the one helper host in main starts it on the
first Live tab run.

### Toolchain helper (all platforms)
`jenny-toolchain` is the Rust program the Workspace IDE toolchain features of row 224
use to capture a project's environment over a line-JSON channel on standard input and
output (the plan is `docs/plans/WORKSPACE_IDE_TOOLCHAINS_2026-12-07.md`). It is built
from the crate in `native/jenny-toolchain/` by `scripts/packaging/build_toolchain.py`
(`npm run build:toolchain`), which needs `cargo` from Rust 1.91 or newer on the build
machine; a missing `cargo` is an error. The script follows the window helper's steps:
it deletes the previous binary, builds with `--locked`, checks that `--version` prints
`jenny-toolchain protocol 1`, copies the result to `build/sidecar/jenny-toolchain`
(`.exe` on Windows) and writes `build/sidecar/jenny-toolchain.manifest.json`. On
Windows the crate's `.cargo/config.toml` links the C runtime statically (cargo finds it
because the build runs from the crate folder), and the script fails the build if the
binary still depends on the Visual C++ runtime. `services/workspace-toolchain-client.js` finds the binary
in `resources/sidecar/` in a packaged app, or in `build/sidecar/` in a checkout.
`tests/workspace-toolchain-e2e.test.js` runs against that binary and skips with a
printed reason when it is not built.

### File-access library (Windows)
`jenny_file_access.dll` is the small Rust library a Windows team host loads to
read and write project files inside the project folder (see
`docs/plans/TEAM_WINDOWS_FILE_ACCESS_SPEC.md`). It is built from the crate in
`native/jenny-file-access/` by `scripts/packaging/build_file_access.py`
(`npm run build:file-access`), which needs `cargo` on the build machine. The
script deletes the previous output, runs `cargo build --release --locked` from
the crate folder (so its static C runtime setting applies) without the
`test-seams` feature, loads the result and fails the build unless it reports ABI
version 1 and build flags 0 and does not export `jfa_test_set_token_state`
(a test-seams library must never ship). It then copies the library to
`build/sidecar/jenny_file_access.dll` and writes
`build/sidecar/jenny_file_access.manifest.json` with the hash (of the library
as built: a signed release signs the copy in `resources/sidecar/`, so the
shipped file's hash differs, and nothing compares them), the toolchain
versions and the crates from `Cargo.lock` (the manifest holds no path from the
build machine). `electron-builder.yml` ships the whole `build/sidecar/`
directory, so it lands in `resources/sidecar/`. The script runs after the
sidecar build, which clears the directory, in `pack:dir`, `pack:release`,
`release:windows` and the Windows release job; `pack:linux` does not run it. It
skips itself on other operating systems, and `--allow-missing-toolchain` makes a
missing `cargo` a skip instead of an error (the release workflow does not pass
it). A source checkout that never ran it has no library: a Windows team host
then reports `file_access_component_missing` and offers no file tools. Local
builds are unsigned; a signed release signs this file as Jenny
(`win.signExts` in `electron-builder.yml`), and "Verify Windows signatures"
checks it.

## Distributing Jenny

### One-command packaged installation

These commands are **pending public export and desktop qualification**. Until
those gates clear, use [release downloads](https://github.com/SaltyPretz3l/jenny/releases/latest).

Windows x64 (PowerShell):

```powershell
irm https://raw.githubusercontent.com/SaltyPretz3l/jenny/main/install.ps1 | iex
```

Linux x64 / Apple Silicon macOS (desktop terminal; experimental):

```sh
curl --proto '=https' --proto-redir '=https' -fsSL https://raw.githubusercontent.com/SaltyPretz3l/jenny/main/install.sh | sh
```

No source checkout or developer toolchain is needed. Complete workspace/model
selection in onboarding. Close Jenny before rerunning to install the latest
stable version. Existing chats, settings and models remain in place.
[Removal instructions](operations/UNINSTALL_AND_DATA_RECOVERY.md).

Root `install.ps1` and `install.sh` are public entrypoints, distinct from the
developer `setup.*` scripts. They need only native OS utilities: Windows x64
uses the NSIS package; Linux x64 chooses apt/deb for Debian/Ubuntu with sudo
and apt available, otherwise a per-user AppImage; Apple Silicon macOS installs the DMG's app. Both POSIX
platforms remain experimental. A desktop session is required.

Both entrypoints resolve GitHub's latest stable release redirect over HTTPS,
checking every redirect before following it. Both pin the selected tag and
verify the exact package against `SHA256SUMS-windows.txt`, `SHA256SUMS-linux.txt`,
or `SHA256SUMS-mac.txt`. Missing packages/checksums fail closed; there is no
fallback to an older release. HTTPS plus release hashes provide download
integrity, not independent publisher authentication. Existing unsigned-build
security prompts remain, including download-origin/quarantine marking.

Direct replacements stage beside the target and retain the previous app until
replacement succeeds; failed restoration leaves an explicitly reported recovery
copy. Native package managers own their installation recovery. Installer locks
serialize these scripts per user, and active Jenny processes block installation.
If a POSIX installer is killed without cleanup, inspect/remove only its empty
`~/.local/share/jenny/.install-lock` directory after confirming no installer runs.
The Windows lock file is inert when its exclusive handle closes.

Run `python -m pytest --noconftest -o addopts= tests/sidecar/test_install_bootstrap.py`
for isolated fixtures. `.github/workflows/installers.yml` runs them on native
Windows, Ubuntu and Apple Silicon runners. Real installs of the latest public
release run only on disposable machines: `bash scripts/packaging/install-native-linux.sh
--route all --from-release v1.3.1` drives both Linux routes in Docker containers
(install, boot, running-app refusal, rerun, upgrade), and the dispatch-only
`real_install` jobs in `installers.yml` run that plus
`scripts/packaging/install-native-windows.ps1` and `install-native-macos.sh` on
GitHub-hosted runners. Never run those two on a developer desktop. See the
release activation checklist for what each platform has proven.

Two ways someone can get Jenny running. Pick per audience.

| Path | For | What they need |
| --- | --- | --- |
| **Clone + setup script** | Developer friends | git, then `setup.ps1` / `setup.sh` (installs Node/Python/Ollama with consent) |
| **Packaged installer** | Desktop users | One command or download: Windows `.exe`, experimental macOS `.dmg`, or experimental Linux `.deb` / AppImage |

Both paths download the default model (Ornith 1.5 9B, pulled as
`hf.co/ornith-ai/Ornith-1.5-9B-GGUF:Q4_K_M`, ~5.6 GB) from the model
publisher's official Hugging Face GGUF repository on first run. **No model
files ship in the repo or the installer** — the install stays small and the
model is always fetched fresh. Ornith is text-only — Gemma 4 E4B remains
available in the model picker for image input.

---

### Clone + setup script

Clone users can remove Jenny with `npm run uninstall` or the platform wrapper.
Dependency/build cleanup and clone deletion are separate prompts. Clone deletion
fails closed unless repository identity is verified, Git is clean, and the
exact directory name is typed. No global runtime, model, or package-manager data
is removed.

See the README "Quick start". A friend clones the repo and runs the OS script;
it verifies prerequisites, installs everything, pulls the model, and launches
Jenny. Idempotent and re-runnable.

---

### Packaged installer

Windows Apps & features launches Jenny's removal assistant; silent uninstall
removes only the app and preserves data. The macOS DMG ships
`Uninstall Jenny.command`; dragging the app to Trash also preserves data. See
[Uninstall and Data Recovery](operations/UNINSTALL_AND_DATA_RECOVERY.md).

Public version tags start CI (`.github/workflows/release.yml`), which builds and
verifies installers from that exact commit and uploads them to an unpublished
draft. The maintainer publishes after every upload job and qualification check
finishes.

#### One-time prerequisites

1. **App icons (already in the repo)** — the macOS build uses `build/icon.png`
   (a ~1024px source); `electron-builder` generates the multi-resolution `.icns`
   at build time, and the Windows build uses `build/icon.ico`. Both files ship in
   the repo, so no manual icon generation is required.
2. **(Optional) Code-signing secrets** — see "Signing" below. Without them,
   builds are **unsigned** (shippable today, with OS warnings).

#### Cutting a release

```sh
# Bump version + tag (use the existing release helper if present), then:
git tag vX.Y.Z
git push origin vX.Y.Z
```

CI then, per OS runner:

1. Sets up Node (from `.nvmrc`) + Python 3.11.
2. Builds the platform sidecar (`scripts/packaging/build_sidecar_artifact.py` →
   `sidecar.exe` on Windows, `sidecar` on macOS).
3. On Windows, builds the native launcher with
   `scripts/packaging/build_native_launcher.py`, which needs a Rust toolchain
   (`cargo`) on the build machine, and the file-access library with
   `scripts/packaging/build_file_access.py`. No other OS needs a Rust toolchain.
   Then runs `electron-builder --win|--mac --publish never`.
4. On `macos-15` ARM64, verifies DMG/ZIP integrity, app/sidecar architecture,
   bundled preload, runtime provenance, and framed initialize through
   `scripts/packaging/verify_macos_release.py` before upload.
5. On public-repository tag pushes only, uploads the verified platform assets
   into the single prepared draft release. A manual workflow dispatch creates no
   draft and publishes nothing; it retains downloadable CI artifacts.

Successful tagged builds upload to the draft for the tag (artifact names are
deliberately version-free so `releases/latest/download/...` URLs are
permanent):

- **Windows:** `Jenny-Setup-x64.exe` + `Jenny-Setup-x64.exe.blockmap` +
  `latest.yml`
- **macOS:** `Jenny-arm64.dmg` + `Jenny-arm64.zip` + `latest-mac.yml`
  (the `.zip` is required for electron-updater on macOS).

After publication, electron-updater uses the matching platform manifest from
that release. A tag or an unpublished draft does not change the latest download.

> The macOS app **must** build on a macOS runner — electron-builder cannot
> produce or sign a `.app` from Windows, and the PyInstaller sidecar is
> platform-specific. The owner develops on Windows, so the macOS installer is
> entirely CI-gated.

#### What a friend downloads

Jenny 1.2.0 provides the Windows installer and experimental Linux AppImage/deb
packages. Linux CI verifies the glibc floor and packaged-app startup; native
installed-format and upgrade checks remain outstanding. macOS stays
experimental until native CI, Apple Silicon install/launch, and public artifact
links are verified. Signing and real-hardware testing status must be recorded
separately from artifact availability; automatic macOS updates remain disabled.

First launch offers a workspace and two alternative model routes: Ollama
installation/model selection, or an existing local/private-network server.
Source users can pass `--existing-server` to skip all Ollama operations while
still installing application dependencies.

---

### Unsigned-build warnings (and how friends get past them)

Until signing is set up, expect:

- **Windows (SmartScreen):** "Windows protected your PC" → **More info** →
  **Run anyway**.
- **macOS (Gatekeeper):** "Apple could not verify…" → right-click the app →
  **Open** (once), or run
  `xattr -dr com.apple.quarantine "/Applications/Jenny.app"`.

Tell friends to expect this; it is normal for an unsigned indie app.

---

### Signing (upgrade path — removes the warnings)

Add these to the public release repository (`SaltyPretz3l/jenny`, Settings →
Secrets and variables → Actions); the release workflow uses them
automatically (no workflow edit needed):

- **Windows, Azure Artifact Signing (preferred):** set all seven or none.
  - Repository *variables*: `JENNY_AZURE_SIGNING_ENDPOINT` (the region
    endpoint, such as `https://eus.codesigning.azure.net/`),
    `JENNY_AZURE_SIGNING_ACCOUNT` (the Artifact Signing account name),
    `JENNY_AZURE_SIGNING_PROFILE` (the Public Trust certificate profile name)
    and `JENNY_AZURE_SIGNING_PUBLISHER` (the certificate's subject CN, exactly:
    for an individual identity this is your validated legal name).
  - Repository *secrets*: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and
    `AZURE_CLIENT_SECRET` for an Entra app registration that holds the
    "Artifact Signing Certificate Profile Signer" role on the profile.
  - With all seven set, the Windows job builds from a generated config that
    extends `electron-builder.yml` with `win.azureSignOptions`,
    `verifyUpdateCodeSignature: true` and `forceCodeSigning: true`, then
    "Verify Windows signatures" fails the job unless the installer, every
    `.exe` in `win-unpacked` and `jenny_file_access.dll` have a valid signature
    from that publisher.
    Vendor-signed executables keep their own signature (`win.signExts`):
    `python.exe` and `pythonw.exe` (Python Software Foundation) and node-pty's
    `OpenConsole.exe` (Microsoft). Signing changes `sidecar.exe`'s bytes, so
    `build/afterPack.js` re-records its hash in the packaged
    `resources/sidecar/manifest.json` (keeping the build-time hash as
    `unsigned_sha256`); without that the app would refuse to start the
    sidecar. With none set the build stays unsigned; with only some set the
    job fails.
  - Once a signed release has shipped, keep signing on: signed installs accept
    only updates signed by the same publisher. Installs from unsigned releases
    record no publisher and update to a signed release normally.
  - SmartScreen still warns until Microsoft has seen enough clean installs of
    files signed by that publisher; the warning text sections and
    README/FAQ wording change only after a signed release ships.
- **Windows Authenticode, certificate file:** `WIN_CSC_LINK`,
  `WIN_CSC_KEY_PASSWORD`. Ignored when Azure signing is configured.
- **Apple Developer ID** ($99/yr): `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`,
  `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`. Then add `notarize: true` to
  the `mac` block in `electron-builder.yml`. **Signed macOS sidecar gate (JB-069):**
  `build/entitlements.mac.plist` intentionally omits `disable-library-validation`;
  because the macOS PyInstaller sidecar currently builds `--onefile` without a
  codesign identity (and loads native wheels from `sidecar-media-site`), before
  shipping a signed/notarized Mac build either move the macOS sidecar to signed
  `onedir` (signing every `.dylib`/`.so` in `sidecar-runtime` and `sidecar-media-site`
  and refreshing `manifest.json` in `afterSign`) or sign only
  `Contents/Resources/sidecar/sidecar` with a sidecar-only library-validation
  entitlement while keeping `Jenny.app` strict, and verify with
  `scripts/packaging/verify_macos_release.py` on the signed bundle.

#### Auto-update notes

Update discovery is explicit in Settings and targets published stable releases.
Windows NSIS and eligible writable AppImages can offer download followed by
explicit installation. Other formats offer manual release-page navigation.
No automatic download or install-on-quit is enabled. A download that receives
no data for two minutes is cancelled and reported as a failed download, which
can be retried (electron-updater's own idle timeout never fires on Electron's
network stack). Mac self-update is a code default, never a launch-environment
switch.

`electron-builder.yml` keeps `verifyUpdateCodeSignature: false` for unsigned
builds; only the Azure-signed release config turns it on. Mac remains
manual until the implementation, signed artifacts and native upgrade path are
qualified together. Build configuration alone does not establish Mac updates
or asset availability.

Tagged builds upload only to a draft release after asset/version validation.
Wait for all upload jobs, qualify the artifacts, then publish the draft.
Never replace published release assets with changed bytes under the same version.

### Linux packages (experimental)

The `release.yml` `build-linux` job builds x64 Linux packages inside
`container: ubuntu:22.04`. This sets the application glibc floor at 2.35.
Ubuntu 22.04 and 24.04 are the tested targets; Debian 12+ and Fedora 36+ are
compatibility candidates. The published artifacts are
`Jenny-x86_64.AppImage`, `Jenny-amd64.deb`, and `latest-linux.yml`. To build
locally, run `npm run pack:linux` on a Linux host.

The AppImage uses the static `toolsets.appimage` 1.0.3 runtime and does not
require libfuse2. Its AppRun adds `--no-sandbox` only when unprivileged user
namespaces are restricted, and Jenny shows a one-time notice plus the
**Settings → Diagnostics** Chromium sandbox row. Never bake `--no-sandbox`
into Jenny's launcher. The `.deb` uses electron-builder's default dependencies
and installs an AppArmor `userns` profile on Ubuntu 24 and newer so Chromium's
sandbox stays on.

Before publishing, the release leg smokes `dist/linux-unpacked` as an
unprivileged user, then packages with `--prepackaged`. The private
`ci-linux-package.yml` pull-request gate follows the same sequence. AppImage
updates use unsigned SHA-512 verification over HTTPS, matching Windows, and
replace the writable AppImage in place; an AppImage in a folder Jenny cannot
write to gets the manual release-page path instead. Automatic updates are off for `.deb`
installs; Settings shows a hint to download the latest package.

Managed `llama-server` on Linux is bring-your-own binary. Set
`JENNY_LLAMA_SERVER_BINARY` to the executable; a Vulkan build is recommended
for NVIDIA and AMD GPUs.

### Ollama on macOS and Linux

The in-app SHA-pinned auto-installer runs on Windows and Linux x64
(`config/ollama-install-manifest.json`). On macOS the setup script offers
`brew install ollama`; the in-app wizard shows a manual
[ollama.com/download/mac](https://ollama.com/download/mac) link and re-scans.

On Linux x64, the in-app installer downloads the release
`ollama-linux-amd64.tar.zst` pinned in
`config/ollama-install-manifest.json` (`platforms.linux.x64`: version, size,
and SHA-256 copied from the release `sha256sum.txt`). Jenny verifies the
archive, extracts it into `$XDG_DATA_HOME/jenny/ollama` (default
`~/.local/share/jenny/ollama`), probes `bin/ollama --version`, publishes it by
rename, and starts `ollama serve` through Jenny's process manager. This needs
no root access, systemd unit, or PATH edit. A system Ollama already on PATH is
detected and used instead. To update the pin, copy the new release's digest
from its `sha256sum.txt` and bump `version`, `sizeBytes`, and `url`.

## Release Provenance and Evidence

Last reviewed: 2026-10-03

### Purpose

This document turns Jenny's packaging, smoke, and failure-drill work into a
release evidence contract. It is Windows-first and extends the existing packaged
sidecar trust chain; it does not introduce a parallel package-integrity path.

Release evidence belongs with the release candidate, not only in local terminal
scrollback. Record the exact candidate values in `RELEASE_NOTES.md`, attach raw
logs or artifacts to the release evidence bundle, and keep this document as the
operator checklist for what must be present before promotion.

### Required Evidence Record

| Evidence | Source | Acceptance |
|---|---|---|
| App version | `package.json`, `pyproject.toml` | Versions match and release notes contain the version section. |
| Source revision | Release tag or commit SHA, plus `build/sidecar/manifest.json` `git_commit` | Release build is from the recorded commit. Dirty-tree builds are allowed only for local smoke and must not be called production-ready. |
| Release assets | `RELEASE_NOTES.md` SHA256 manifest block, `dist/latest.yml` updater metadata | SHA256 rows match current `dist/` files; updater SHA512 remains in `latest.yml`. |
| Packaged sidecar artifact | `build/sidecar/manifest.json` and packaged `resources/sidecar/manifest.json` | Manifest `api_version`, `artifact_name`, `sha256`, `git_commit`, and artifact bytes are recorded. |
| Builder environment | CI run metadata or local release worksheet | Windows builder, `.nvmrc`, npm lock install, Python 3.11, all three hashed Python locks, `--no-build-isolation`, `pip check`, and `SOURCE_DATE_EPOCH` state are recorded. |
| Managed Python runtime bundle | `config/python-runtime-bundle-lock.json`, generated embed/wheel manifests, packaged `resources/python-*` | CPython 3.13.14 source hash, lock fingerprints, every generated file hash, and packaged resource presence pass the fail-closed checker. |
| Signing state | `electron-builder.yml`, CI signing variables and secrets, the release job's "Verify Windows signatures" step, `signtool verify` when available | Release notes say signed, unsigned, unsigned-dev, or blocked. Signing status must be explicit; current owner-approved Windows releases are unsigned until the Azure Artifact Signing settings are configured and a signed release has been verified. |
| Notarization state | Platform release notes | Windows-only releases record `not applicable`. Experimental macOS build verification does not qualify a public notarized channel; native install/launch evidence and signing/notarization gates remain required. |
| Automated packaged smoke | `npm run release:smoke`, `artifacts/logs/packaging-smoke-phase4.log` | Smoke validates sidecar manifest integrity, source freshness, initialize probe, launch resolver, packaged app readiness, and `launchSource == "packaged-binary"`. |
| Core local-model evidence | `docs/operations/release-evidence/w1-a-core-local-model.json` plus its ignored artifact references | Exact release targets, live Ollama reliability/sampling, direct-vLLM disposition, real vision/refusal, packaged readiness, and managed restart rehydration are explicit; any blocked direct engine or owner UI gate holds W1-A. |
| Manual smoke | Completed `MANUAL_TEST_MATRIX.md` template | Release notes include reviewer, machine, app path, temp profile, workspace, model/runtime, stream id, diagnostic paths, deviations, and release decision. |
| Failure drills | Packaged failure-drill notes plus focused test evidence | Missing manifest/artifact, hash mismatch, stale commit, launch-probe failure, and approval terminal outcomes fail closed and do not fall back to `python -m sidecar`. |
| SBOM and dependency audit | `dist/sidecar-sbom.json`, package locks, audit outputs | Existing sidecar SBOM is attached; npm/Python advisory results or explicit deferrals are recorded. |
| Bundled app/tool assets | `electron-builder.yml`, `skills/`, `services/tools/tool-manifest.json`, `vendor/` | First-party bundles are named; vendored or promoted third-party assets have source, version, license, hash, and rollback notes. |
| Rollback and reinstall decision | Release notes and support handoff | Decision says promote, hold, rollback, reinstall, or rebuild, with the reason and data-preservation expectation. |

### Source Identity

Record the release tag or commit SHA before packaging. The sidecar artifact
manifest also carries `git_commit` and `git_dirty`; the packaged smoke rejects
stale sidecar commits unless `--allow-stale-source` is used for an intentional
negative check. A dirty local smoke is useful evidence, but it is not production
provenance.

Minimum source fields:

- Release tag or commit SHA.
- `git status --short` state at build time.
- `build/sidecar/manifest.json` `git_commit` and `git_dirty`.
- GitHub Actions run id or local builder identity.
- Release notes section that names the exact candidate.

### Release Notes Evidence Block

`RELEASE_NOTES.md` contains a `Release Evidence` template for the current
candidate. Fill every field before publish. Use `not run`, `blocked`, or
`not applicable` when evidence is intentionally absent so an empty row cannot be
mistaken for a passing gate.

### Artifact Hash Expectations

Jenny currently has three hash layers:

- Human release audit: `RELEASE_NOTES.md` contains a SHA256 manifest block for
  published `dist/` assets. The maintainer runs
  `python scripts/release/append_sha_manifest.py dist\*.exe dist\*.yml`
  (private source repository tooling) after building the release candidate.
- Updater metadata: `electron-updater` uses `latest.yml` SHA512 metadata for
  update verification.
- Packaged sidecar trust: `build/sidecar/manifest.json` records the sidecar
  artifact SHA256, API version, source commit, dirty state, Python executable,
  PyInstaller version, and build timestamp metadata.

Before publish, the release operator should run:

```powershell
python scripts/checks/check_release_manifest_block.py --require-assets
python scripts/checks/check_release_metadata.py
python scripts/checks/check_release_version_policy.py
```

For documentation-only updates, the non-strict manifest-block check is enough to
validate the release-notes block shape when `dist/` assets are unavailable.

### Packaged Sidecar Trust Chain

The packaged sidecar trust model is:

1. `python scripts/packaging/build_sidecar_artifact.py` builds
   `build/sidecar/sidecar(.exe)` and writes `build/sidecar/manifest.json`.
2. `electron-builder.yml` copies `build/sidecar/**` to packaged
   `resources/sidecar`.
3. `services/backend/packaged-sidecar-launch.js` accepts the packaged sidecar
   only when `resources/sidecar/manifest.json` is present, `api_version` matches
   `SIDECAR_API_VERSION`, `artifact_name` is a filename inside the sidecar
   directory, the artifact SHA256 matches the manifest, and a `--version` probe
   reports the expected API version.
4. `scripts/packaging/smoke_packaged_flow.py` repeats the manifest/hash/source
   checks, probes packaged `initialize`, launches the unpacked packaged app, and
   requires `launchSource == "packaged-binary"`.
5. On a Windows machine where Smart App Control is enforcing, a freshly built
   unsigned `sidecar.exe` can be blocked (`WinError 4551`), so step 4 cannot
   pass there reliably. `scripts/packaging/smoke_packaged_linux_docker.py` runs
   the `ci-linux-package.yml` steps instead, through the packaged-app smoke, in
   a local Ubuntu 22.04 container. It needs Docker Desktop with Linux
   containers. The toolchain image lives in `scripts/packaging/linux-smoke/`.
   The checkout as on disk streams in on stdin, and named volumes cache npm,
   pip and Electron downloads. `run_ci.py` switches to it automatically on
   such a machine. It covers the packaging pipeline, not Windows-only packaging.

Packaged builds must fail closed when the packaged artifact is missing,
untrusted, stale, or not runnable. They must not silently fall back to
`python -m sidecar`; that launch path remains development-only.

### Builder Environment

Release candidates should be built on Windows with:

- Node from `.nvmrc` and `npm ci` from `package-lock.json`.
- Python 3.11.
- Build backend installed with
  `python -m pip install --require-hashes --only-binary=:all: -r requirements-build-lock.txt`.
- Sidecar packaging dependencies installed with
  `python -m pip install --require-hashes -r requirements-lock.txt`.
- Editable sidecar install with
  `python -m pip install --no-build-isolation --no-deps -e .`, followed by
  `python -m pip check`.
- The Windows runtime bundle generated with
  `python scripts/build-python-runtime-bundle.py` and accepted by
  `python scripts/checks/check_python_runtime_bundle.py`.
- Optional `SOURCE_DATE_EPOCH` recorded for stable manifest timestamp metadata.
- Signing secrets supplied through CI or local environment variables, never
  committed certificate paths.

The private attestation workflow is retired. Current release builds validate and hash candidate assets before draft upload; they do not claim an artifact attestation or publisher signature.

### Signing and Notarization

Windows signing is configured through `electron-builder.yml` with Authenticode
SHA-256 signing when signing secrets are provisioned. The current unsigned channel sets `verifyUpdateCodeSignature: false`; enable signature verification only with a qualified signed update channel. Local unsigned smoke
builds are allowed so developers can validate packaging without a certificate.

Release notes must record one of:

- `signed`: Authenticode verification passed and the signing identity is named.
- `unsigned`: the explicitly recorded owner-approved unsigned release channel.
- `unsigned-dev`: unsigned local smoke without release qualification.
- `blocked`: signing was required but failed or could not be verified.

Notarization is not applicable for current Windows-first releases. If macOS
packaging is enabled later, notarization evidence becomes a required row in the
release evidence record before macOS promotion.

### Smoke and Failure-Drill Evidence

Automated packaged smoke evidence comes from `npm run release:smoke`. Attach or
copy the relevant lines from `artifacts/logs/packaging-smoke-phase4.log`,
including:

- Sidecar artifact path and manifest path.
- Manifest API version, source commit, and artifact SHA256.
- Signing status, if `signtool` was available.
- Packaged launch-probe result.
- Packaged sidecar `initialize` probe result.
- Packaged app smoke result and `launchSource`.

Manual smoke evidence comes from `MANUAL_TEST_MATRIX.md`. Keep a
completed copy or pasted template in the release evidence bundle and summarize
the decision in `RELEASE_NOTES.md`.

Failure-drill evidence should state the failed condition, expected behavior, and
actual result. Minimum drills for this baseline:

- Missing packaged sidecar manifest or artifact blocks packaged startup.
- Sidecar artifact SHA mismatch blocks packaged startup.
- Stale sidecar `git_commit` blocks packaged smoke unless explicitly allowed for
  the negative drill.
- Packaged launch resolver does not choose `python -m sidecar`.
- Managed approval denied, cancelled, timed out, and preempted outcomes produce
  terminal tool results instead of hanging or executing the side-effecting tool.

### Rollback and Reinstall Decision Points

| Condition | Decision |
|---|---|
| Hash mismatch, missing sidecar artifact, missing manifest, stale commit, or failed packaged initialize probe | Hold the candidate. Rebuild or repair packaging; do not publish and do not bypass with dev fallback. |
| Signing verification unavailable on local smoke | Mark as `unsigned-dev`; local smoke does not qualify a release. For an owner-approved unsigned release, record `unsigned` explicitly with the actual candidate checks. |
| Signing is required for the selected release channel but verification fails | Hold publication until signing is fixed and affected smoke is rerun. The current unsigned channel must not claim a publisher signature. |
| Manual smoke fails on clean temp profile | Hold candidate and capture diagnostic dumps plus the representative stream id. |
| Failure drill does not fail closed | Block release; this is a trust-chain regression. |
| User needs reinstall of the same version | Reinstall the verified installer from the selected release channel; preserve `%APPDATA%\jenny` unless the user explicitly chooses a data reset. |
| User needs rollback to a prior release | Use the previous verified installer and matching updater metadata from the selected release channel. Verify release-compat coverage before downgrading across schema changes; export user data first if rollback safety is uncertain. |
| Local model or tool asset failure | Repair the local engine/tool installation separately. Current release packages do not bundle model weights, `llama_server_extract/`, language servers, or optional ML/audio/content extras. |

### Manual vs Automated

Automated today:

- Sidecar packaging build and manifest emission.
- Sidecar SBOM emission through `npm run sbom:sidecar`.
- Electron package commands that run sidecar SBOM first.
- Packaged smoke through `npm run release:smoke`.
- Release metadata, version-policy, and SHA256 manifest-block checks.
- GitHub release evidence upload and attestation for build outputs.

Manual today:

- Choosing and recording the release source commit or tag.
- Provisioning and verifying signing identity for production release builds.
- Running and recording the manual test matrix.
- Interpreting local model, speech device, visual UI, and performance-baseline
  evidence.
- Recording failure-drill evidence and release decision in the release notes.
- Deciding rollback/reinstall behavior for a failed or withdrawn candidate.

### SBOM and Dependency-Audit Plan

Existing sidecar SBOM path:

- `npm run sbom:sidecar` runs `python scripts/packaging/emit_sbom.py`.
- Output is `dist/sidecar-sbom.json`.
- Sources are `requirements-lock.txt`, `requirements-build-lock.txt`,
  `requirements-python-runtime-lock.txt`, and the pinned CPython bundle
  contract. The SBOM labels each dependency scope and records lock/manifest
  hashes plus the interpreter source hash.
- The SBOM covers the packaged sidecar, build backend, and managed data runtime.
  It is not a substitute for the sidecar binary or generated-resource manifests.

Npm dependency plan:

- Keep `package-lock.json` as the npm install source for release builds.
- Run `npm audit --omit=dev` for production dependency advisory evidence and
  record the result, accepted exceptions, and any override rationale.
- Add a pinned npm SBOM generator in a follow-up release-tooling task. Prefer an
  npm-native SBOM command when the pinned npm version supports the desired
  CycloneDX output; otherwise pin a CycloneDX npm generator as a dev tool and
  emit `dist/npm-sbom.json`.
- Include app version, package-lock hash, production/dev dependency distinction,
  and npm override notes in the generated SBOM or adjacent evidence.

Python dependency plan:

- Keep `requirements-lock.txt` as the packaged sidecar dependency lock and
  require hashes for artifact builds.
- Keep the build backend in `requirements-build-lock.txt`, align its exact
  setuptools/wheel pins with `pyproject.toml`, and install the project with
  `--no-build-isolation` so the backend cannot be independently resolved.
- Keep the complete CPython 3.13 Windows x64 wheel closure in
  `requirements-python-runtime-lock.txt`; runtime bundle generation accepts
  binary wheels only and requires every artifact hash.
- Keep optional `content`, `media`, `spreadsheet`, `office`, `speech`, `dev`,
  and `all` extras out of the packaged artifact profile unless a release plan
  explicitly promotes them.
- Add a pinned Python advisory gate in a follow-up release-tooling task, such as
  a lockfile-oriented `pip-audit` run, and record accepted advisories with owner,
  reason, and expiry.
- If an optional extra is promoted into packaged runtime, regenerate the lock,
  update the sidecar SBOM, run package smoke, and record the package-size and
  feature-risk decision.

Packaged sidecar artifact plan:

- Treat `build/sidecar/manifest.json` as the artifact-integrity source of truth.
- Attach or copy the packaged `resources/sidecar/manifest.json` fields into the
  release evidence bundle.
- Keep the sidecar SBOM dependency-oriented. Do not replace the binary trust
  chain with SBOM-only evidence.

Bundled model, runtime, and tool asset plan:

- Current state: Windows v1 bundles the verified CPython 3.13.14 embeddable
  interpreter and managed data-runtime wheelhouse. Model weights,
  `llama_server_extract/`, language servers, and optional ML/audio/content
  stacks are not bundled.
- Current first-party packaged tool assets include `services/tools/tool-manifest.json`
  and `skills/**`.
- Current app-resource bundles include `vendor/pretext-layout.umd.js`, which is
  derived from the npm-locked `@chenglou/pretext` dependency and regenerated with
  `node scripts/build-pretext-umd.js` after an `npm ci`. Record its source
  package version, that command, license, and SHA256 in the release evidence
  until a dedicated vendor-asset manifest exists.
- Vendored UI asset record: `renderer/inventory/assets/search.svg` comes from
  Tabler Icons v3.46.0 release commit `8ac7d81` at
  `https://github.com/tabler/tabler-icons/blob/v3.46.0/icons/outline/search.svg`,
  under the MIT License (Copyright (c) 2020-2026 Paweł Kuna). Jenny's packaged
  copy has SHA256 `58EBAB223F1EA91FB48F172AEB5779D8B26BE274E794948245A6E64996B0560D`
  and differs only by its embedded attribution/license comment. Update policy:
  review a pinned upstream release, replace the SVG, retain the notice, and
  refresh this hash plus focused tests in the same change. Packaging path:
  `renderer/inventory/assets/search.svg` through the builder's `renderer/**/*`
  rule. Rollback: restore the last reviewed asset/hash or revert the shared
  search-icon CSS in the same release. Smoke coverage: package-contract verifies
  the hash, notice, provenance fields, and builder inclusion; the owner GUI gate
  verifies the search glyph in Chats and Settings.
- Any additional non-lock vendored assets need explicit source, license,
  version, hash, update policy, and rollback evidence.
- Before bundling any local model, model server, language server, native helper,
  or third-party tool asset, add a provenance manifest with source URL, upstream
  version, license, SHA256, update policy, packaging path, rollback behavior,
  and smoke coverage.

### Evidence Locations

- `RELEASE_NOTES.md`: release-visible summary, SHA256 manifest block, manual
  matrix summary, signing state, known deviations, and release decision.
- `docs/BUILDING.md` (this document, Release Provenance and Evidence
  section): stable evidence contract and operator checklist.
- `docs/BUILDING.md` (this document, Packaging Flow section): build and
  smoke commands plus sidecar trust-chain notes.
- `MANUAL_TEST_MATRIX.md`: manual evidence template.
- `artifacts/logs/packaging-smoke-phase4.log`: raw packaged smoke log.
- `dist/sidecar-sbom.json`: sidecar dependency SBOM.
- `docs/operations/release-evidence/w1-a-core-local-model.json`: sanitized,
  durable W1-A result and blocker record; referenced raw artifacts remain under
  ignored `artifacts/release-evidence/` and must obey the same redaction rules.
- GitHub Actions release evidence artifact: build outputs and attestation for
  `build/sidecar/**` and `dist/**`.

## Hosted browser build

End users can use `docker-setup.ps1` or `bash docker-setup.sh` with Docker/Compose
only; follow [the guided quick start](operations/HOSTED_QUICKSTART.md). The
containerized wizard and optional manual deployment share one image and runtime
Compose definition. Fresh setup uses authenticated localhost HTTP and offers the
offline command sandbox. The worker requires Linux cgroup v2; it fails closed
when its namespace, mounts, capabilities or resource controls do not match the
supported Compose contract. Docker Desktop must run Linux containers.

`npm run build:browser` bundles the browser entrypoint with esbuild into three
static assets. `npm run test:host` runs the bounded host contracts; provision the
repository Python environment first. Docker's independent Linux amd64 target uses
Node 24.19/Python 3.11 and `server/requirements-lock.txt`. The image contains the
Node service dependency closure and framed Python runtime, not Electron. See
[HOSTED_JENNY](operations/HOSTED_JENNY.md) for private-network configuration,
qualification, profile volumes and recovery. No image publication is automatic.

### Updater publication and trust

The manual stable channel is owned by Electron UpdateService. Version discovery
also works for manual-install formats; self-install eligibility is unchanged.
GitHub access occurs only on explicit checks/downloads or opening Releases.
The updater staging header is a constant, not a per-install identifier.

Use Release Process
for draft-only CI uploads, tag/artifact/hash verification, owner publication,
and recovery. `release:windows` now builds a candidate without publishing.
The old private attestation job is retired; no artifact attestation is claimed.
Current unsigned Windows/AppImage integrity relies on SHA512 metadata over HTTPS,
which does not independently authenticate a compromised release publisher.
Keep Authenticode/notarization as a separately qualified signing program.

Localhost and execution qualification uses the same image in two containers:

```sh
node scripts/packaging/smoke-host-setup.js jenny-host:ci --localhost
```

This disposable-project lane drives the real setup TTY and compiled Chromium UI,
uses a deterministic OpenAI-compatible model fixture, checks explicit command
approval/denial/cancellation, and proves worker identity, offline networking,
bounded resources, descendant teardown and durable crash recovery. It never uses
an owner model/profile or publishes an image. The private HTTPS setup lane remains
`node scripts/packaging/smoke-host-setup.js jenny-host:ci`. Real model generation,
owner-device/private HTTPS and full backup/restore are separate release gates.
## Optional desktop command worker

`electron-builder.yml` packages only `Dockerfile.worker`, `config/command-worker-image.json`, and the allowlisted Python worker files under `resources/command-worker`; the context builder remains an application script. The application builds the worker locally, records its content digest and launches an immutable image ID. No image publication or browser deployment is needed. Run `node scripts/packaging/probe-desktop-command-worker.js` with a local Linux Docker daemon to qualify the actual stdin transport; add `--recovery` for controller-crash and journal recovery. See [desktop sandbox operations](operations/DESKTOP_COMMAND_SANDBOX.md). Linux/macOS live qualification remains outstanding.

## Packaged tool verification

The sidecar build derives frozen imports from the lazy tool registry and runs
the resulting executable's `--self-check`, resolving every handler without
executing tools. Packaged-flow smoke also runs the headless builtin-tool probe
against a disposable workspace:

```powershell
.venv/Scripts/python.exe scripts/packaging/probe_packaged_tools.py build/sidecar/sidecar.exe
```

For Windows development-tool discovery and a long background-job qualification,
add `--desktop-env --long-seconds 610`. This checks Python/Node/npm, completes a
production router turn, then checks the still-running packaged job through its
terminal result. It does not run project tests or benchmarks. The ordinary probe
needs no GUI, model inference, installed-profile access, or network.

For native desktop command resource qualification on Windows, run:

```powershell
.venv/Scripts/python.exe scripts/packaging/probe_command_resources.py --artifact build/sidecar/sidecar.exe
```

This uses production MCP config assembly and transport. A bounded 768 MiB
allocation fails under the former 512 MiB outer job and succeeds under the native
desktop policy. The probe also verifies subsequent calls and cancellation/shutdown
of large-memory descendants. It uses disposable files and no project verifier.
