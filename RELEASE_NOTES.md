# Release Notes

## 1.16.1 - 2026-12-29

Jenny 1.16.1 makes Force local work with llama-server models, removes unused
crash-reporting code, and adds "Explain this" to permission requests. It also
tightens Remote Control and Team.

### Changelog

**Features**

- **Explain this.** When Jenny asks for permission, press "Explain this" to read
  what the request does, what it affects and what happens if you allow it. Only
  you see the answer, and it is not added to the chat. It can be wrong, so still
  read the request.

**Reworks**

- **Force local works with llama-server and NInfer.** It accepted only Ollama and
  vLLM models. Now it also runs a model on a server Jenny starts, including a
  downloaded model you have not loaded yet. While it is on, prompts for those
  models go only to a server Jenny started, never to a saved server address.
- **No crash reporting.** Jenny contained crash-reporting code (Sentry) that was
  never connected. It is gone, along with its settings. The FAQ now names the one
  thing Jenny downloads on her own: a model list from GitHub, at most once a day.

**Fixes**

- The line above a draft no longer says "Nothing was saved" for a moment after you
  allow a new file.
- With Force local on and Ollama not running, messages no longer wait about two
  seconds before they start.
- Fetching and staging from a paired phone ask for a fresh passkey check.
- A turn that uses the browser or Computer Use stays limited to phones with Full
  control, even after you switch those tools off in the chat.
- A page Jenny made can no longer open a WebRTC connection through a nested frame
  on the phone.
- Team tickets count toward the project's storage limit, and a daily brief that is
  switched off no longer runs from "Run now".

### Migration and qualification

- No saved data changes format: sessions stay at 32, usage history at 5, memory at
  11, shell configuration at 64, tool permissions at 3, and the sidecar
  `API_VERSION` remains `2026-10-15`. An old crash-reporting choice is dropped when
  the settings load.
- Coming from 1.15.0 or earlier, read the 1.16.0 notes below first and back up your
  profile.
- Force local was tested with a real llama-server model. NInfer was covered by
  automated tests only.
- Windows is the supported desktop platform. Linux x64 and Apple Silicon
  downloads are experimental. The Windows installer is unsigned, and the Apple
  Silicon build is not signed or notarized.
- The tagged release workflow built and verified all three platforms. GitHub had
  no free Mac machine once; the second attempt on the same commit passed.
  [Tagged release workflow](https://github.com/SaltyPretz3l/jenny/actions/runs/52621694898)

### Download checksums

Published 2026-12-29 from public `a2bf3b4e` and private `1af1e75a5` (tag `v1.16.1`).

<!-- JENNY_RELEASE_SHA256_MANIFEST_START -->
| File | SHA256 |
| --- | --- |
| dist/Jenny-amd64.deb | 5d5e475a5f004e9b609cf4a56615bfc707884c491d708dce2877948cf27c4c9e |
| dist/Jenny-arm64.dmg | 29239a36ddc04d4f8247c6010716bc1f39094ae69cc327e30025a06e781a2d4c |
| dist/Jenny-arm64.zip | 43cf3c4f1b4b1fc6503eed9ff2c587b539898b548f4db1052bd3cfeac43e7a12 |
| dist/Jenny-Setup-x64.exe | 63085e198db8ad3e3191ca98622033903508f19a0b8ff26fb2c872aace15d8b3 |
| dist/Jenny-Setup-x64.exe.blockmap | ddc951d4245b83d8ac560b9a5517f34a1d95d37ea83df75da7ff866a7f176cd1 |
| dist/Jenny-x86_64.AppImage | d6efd246454355c67a5c512b5df26ba55f28508e4ddc20e0ed4a25bd36ce70b0 |
| dist/latest-linux.yml | 9a55f575277344b6414a8a96c4c11a88d89037137121ce332ef3dae6116c74cc |
| dist/latest-mac.yml | 5f805abce32993f1c00d590e30fc77b921ac0c30c2f36f8228c6fa397ec739fe |
| dist/latest.yml | 76436fcf0f5dfce79b6730882f66d1de77817a97460edd389d5a931d977dc71f |
| dist/SHA256SUMS-linux.txt | 2cc9ee28c69af6d5cd06569521c4c64d09150505fad6e14e71630afd3819e850 |
| dist/SHA256SUMS-mac.txt | aa51fc37aad942c600110fae5300bcdba5bd12462b0e87d8a04473d0e283bdbe |
| dist/SHA256SUMS-windows.txt | 5e5660e574104c49f4413f1053e9df28b2cfe1290f098da0ad25ba7df240c335 |
<!-- JENNY_RELEASE_SHA256_MANIFEST_END -->

## 1.16.0 - 2026-12-28

Jenny 1.16.0 finds words inside old chats, reads an offline copy of Wikipedia,
and lets helpers test their own work before you merge it. It also includes the
December reliability and security fixes through JB-702.

### Changelog

**Features**

- **Search and bookmarks.** Search looks inside messages and opens the chat at
  the match. Bookmark a message to find it again from the Bookmarks tab. Both
  also work on a paired phone, and Team messages can be bookmarked privately.
- **Mark up a picture.** Crop a picture, cover private parts, and add arrows,
  boxes and words before you send it. Jenny gets the marked-up picture, never
  the original.
- **Where we left off.** The Project tab has a Recap of open work, changes and
  recent checks. A written summary by Jenny is optional.
- **Save what worked as a skill.** Turn a chat into a command you can reuse.
  Jenny drafts it, and you edit and save it.
- **Offline Wikipedia.** Jenny can search and read a Wikipedia file on your PC
  and cite the articles. It is off by default and Windows only. You supply the
  file, and Jenny offers to download the Kiwix program that reads it.
- **Helpers do more.** Reading helpers can use the web when the chat can.
  Editing helpers can run commands in their own copy of the project, under your
  approval rules. Jenny can then offer the edits on a card you merge in one
  click.
- **Point at something in a preview.** Click part of a plain HTML page in
  Workspace to see the HTML and CSS lines behind it and ask Jenny for a change.
- **"Only me" pages.** Local pages you open in the Browser panel are yours
  until you let Jenny use them.
- **Debugger.** A local model can read where a paused program stopped and what
  its variables hold. It cannot step or change anything.
- **Run from Workspace.** Run a program or script from the file list or its tab.

**Reworks**

- The MCP connection panel leads with status and the next step.
- API cost now counts helpers, chat summaries, reply suggestions, prompt
  improvement and commit messages.

**Fixes**

- An answer to an approval reaches only its own chat, and Always allow is saved
  only when the waiting call runs.
- Pages Jenny makes can no longer open WebRTC connections.
- A chat you lock while Compact or a handoff is running is not sent to a cloud
  model.
- A web page with badly broken CSS can no longer close Jenny.
- Compact pressed just as a reply begins now says to wait, and it no longer fails
  because Jenny was tidying her memory.
- Force local now says why it cannot use a model.
- Merging a helper's edits asks first when files it wrote would be left behind,
  such as files Git ignores.
- Local models that cannot switch thinking off, such as Glimmer, no longer run
  out of room before a short background answer.
- Tightened guards for Git, network shares, shell commands and Computer Use.
- A Team host announces an internet address its router gave at once.

### Migration and qualification

- Canonical sessions migrate from 31 to 32 and usage history from 3 to 5. Team
  bookmarks add a new file on your PC. Memory stays at 11, shell configuration
  at 64, tool permissions at 3, and the sidecar `API_VERSION` remains
  `2026-10-15`.
- Back up your profile before you update. Jenny 1.15.0 cannot write to chats
  that 1.16.0 has migrated, so do not downgrade with the same profile.
- Update every PC in a Team together. A 1.15.0 member on a 1.16.0 host has not
  been tested.
- Offline Wikipedia needs a Wikipedia file in the ZIM format. Jenny does not
  download one.
- Windows is the supported desktop platform. Linux x64 and Apple Silicon
  downloads are experimental. The Windows installer is unsigned, and the Apple
  Silicon build is not signed or notarized.
- Team was tested with a simulated second PC, not on two physical machines.
  Git sign-in windows and installation on Apple Silicon hardware remain
  unverified.
- The packaged Windows app opened a small 1.15.0 profile with its chats, settings
  and usage history intact. Running the installer over an installed 1.15.0 has
  not been tested.
- The tagged release workflow built and verified all three platforms. GitHub had
  no free Mac machine twice; the third attempt on the same commit passed.
  [Tagged release workflow](https://github.com/SaltyPretz3l/jenny/actions/runs/52429213210)

### Download checksums

Published 2026-12-28 from public `d5526269` and private `e5774dd94` (tag `v1.16.0`).

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | 0e0a7a244ffe5d53d9182826e6eaf3c260d2ebd4919bcd55ac21e96fc9732221 |
| dist/Jenny-Setup-x64.exe.blockmap | 99a873b04d73e261d8c1ce33b39c309a5acef2a16404a33ba8cae229fda48dda |
| dist/Jenny-amd64.deb | 7bfa049511b58fb69bfe0a0a6496563cd52ff84764371adb8fd7148c2b6e98fb |
| dist/Jenny-arm64.dmg | e0ea0820d11589827bd6f1b9c3e2bf0e818e2f3adf34171e6a17ff49279d6e56 |
| dist/Jenny-arm64.zip | 29ebdeb4f162269d34b05e722b63f72c845bd025ec23bbd1226060ae45db0920 |
| dist/Jenny-x86_64.AppImage | 2ed7b2a4751b961ad58788290d3542412369e8eb66f2903679edf86418f45e0b |
| dist/SHA256SUMS-linux.txt | a4f5b1717c38568740e9880e3db7e951726867445fe6acdfec03e7d35ae7699b |
| dist/SHA256SUMS-mac.txt | 308f8ff0239e2014686e9256e592cbcb7d07771b0f906310c345d13408879e5b |
| dist/SHA256SUMS-windows.txt | 430e948ec741ee4e4d193633314c8132349bac9aea10966aa30b5ab71373cf88 |
| dist/latest-linux.yml | 78ae85d79e363e763561c9da9f44e455543a37af9e4096b1afdb64f89cc17877 |
| dist/latest-mac.yml | b77091bf80330393a71cbcea89865bc43c125811f2105b86882d17cb0f6e9a0a |
| dist/latest.yml | bfc59919498b4602ec159811eb463bfa182c2e4dea20fdcea3dcd6bc14f69f61 |

## 1.15.0 - 2026-12-25

Jenny 1.15.0 gives her helpers that can keep working, edit in their own copy of
a project and run as specialists you approve. A paired phone can now do far
more, Team projects get tickets and a live view, and the Git panel can fetch,
pull and push. It also includes the December reliability and security fixes
through JB-602.

### Changelog

**Features**

- **Helpers and specialists.** Helpers can run in the background, report back
  to the chat, and be stopped, messaged or continued later. With your
  permission they edit files in a separate Git worktree that you review and
  merge. Reusable specialists run only after you approve their exact contents.
- **Full control from your phone.** You can turn on Full control for a paired
  phone, one phone at a time, from Settings on your PC. It then covers chats,
  permissions, files, Git, a terminal, boards and Teams. It is off by default,
  needs HTTPS and a passkey, and asks for the passkey again for risky actions.
  The phone page is also redesigned.
- **Team tickets and Live.** Projects have tickets with a list, a board,
  comments and links to chats. Jenny can suggest ticket changes, and a member
  accepts them. The Live tab shows a page, picture or 3D model as it changes.
- **Git in Workspace.** Fetch, Pull and Push buttons, with live commit progress.
  Only you can press them. Jenny never force pushes, and Pull is fast-forward
  only.
- **Permissions.** Give Jenny read access to chosen files and folders outside a
  project, leave items out of a folder, and set command and MCP tool rules for
  one project.
- **Project hooks.** Run your own scripts when a chat starts, around tool calls
  and when a turn ends. Each script runs only after you review its contents.
- **Two models at once.** A ChatGPT or API-key chat can answer beside a chat on
  your local model, and the local model stays loaded.
- **In chat.** Enhance prompt rewrites a draft in place. Long replies show where
  their time went. Review findings are easier to scan. Attach more pictures at
  once, and let Jenny look again at an earlier one.

**Reworks**

- The context meter names the point where the next turn really compacts, and it
  follows a running reply.
- Team project settings are on one page, and messages appear as soon as you send
  them.
- Follow-up messages on a local engine re-read only what is new, and long turns
  redraw less.
- Sending in Auto no longer asks "Turn on Auto run?" first. Full Auto keeps its
  warning.
- The bundled llama.cpp build list is updated for newer models.

**Fixes**

- Tightened guards for Git, shell commands, private files such as `.env`,
  Computer Use, Team invitations and Remote Control.
- Checkpoints, Undo and Redo no longer run a program that only a project's own
  Git settings name. Git LFS and git-crypt keep working.
- Fixed saved chats that could not send again after 1,024 messages, approvals
  that were lost across a restart, and model switches that failed or showed the
  wrong model.
- Corrected cloud prompt caching and cost estimates, including long Claude
  Haiku requests.

### Migration and qualification

- Canonical sessions migrate from 30 to 31 and memory from 10 to 11. Desktop File
  access rules migrate from 1 to 2. Team audit logs move from 8 to 9 and project
  audit logs from 5 to 7, and Team tickets add a new store. Shell configuration
  stays at 64, tool permissions at 3, and the sidecar `API_VERSION` remains
  `2026-10-15`.
- Back up your profile before you update. Jenny 1.14.5 cannot write to chats or
  memory that 1.15.0 has migrated, so do not downgrade with the same profile.
- A project whose own Git settings define another content filter, such as a
  local `nbstripout`, gets no checkpoints or Undo until you move that filter to
  your global Git settings.
- Update every PC in a Team together. A 1.14.5 member on a 1.15.0 host has not
  been tested.
- Windows is the supported desktop platform. Linux x64 and Apple Silicon
  downloads are experimental. The Windows installer is unsigned, and the Apple
  Silicon build is not signed or notarized.
- Team was tested with a simulated second PC, not on two physical machines.
  Installed upgrades with an existing Windows profile, Git sign-in windows and
  installation on Apple Silicon hardware remain unverified.
- The tagged release workflow built and verified all three platforms. Its first
  attempt stopped on one Linux test and on GitHub having no free Mac machine;
  the rerun of the same commit passed. [Tagged release workflow](https://github.com/SaltyPretz3l/jenny/actions/runs/51900950018)
- Known issue, also in 1.14.5: a Team host that maps a router port can miss
  announcing its internet address when the router answers almost at once. It is
  rare, and fixed for the next version.

### Download checksums

Published 2026-12-26 from public `2fb5722c` and private `93037334f` (tag `v1.15.0`).

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | 1c8614506ce9fa22c2bbb4981ce09241023fb0a644b45f686f9a5c2d35d0c3b3 |
| dist/Jenny-Setup-x64.exe.blockmap | c14ae970d616dd318530645f76203dd11e4a420833f0411c4d15de85d443e3fe |
| dist/Jenny-amd64.deb | 076a857919a2fc06c3388ee021e29849c92894dc93d4763ea1bc521b9e430475 |
| dist/Jenny-arm64.dmg | 2fc0a437737482b17b02b34c32f3092faeef24645197db2ae56fb8c2d8bda04e |
| dist/Jenny-arm64.zip | d49504d19d27d858401c826949223e589e9cbdc38919a44409fdc6e0a3c036f5 |
| dist/Jenny-x86_64.AppImage | 7fb3fa68001f3c2add7b3b78ea427d529e2d62d9d0dfc9534d7df6a83cc0a2b7 |
| dist/SHA256SUMS-linux.txt | 6495c1a26b17cd7022bdf5cef8eeb4113e80873b5f33f2073e5230787a537813 |
| dist/SHA256SUMS-mac.txt | 19020be00f311e7a4f8ad11f78cf1e64af6ece034bf20da81d6979789556d6b4 |
| dist/SHA256SUMS-windows.txt | 372fd0ac4e59d8be1c2a46d7a4f8fa75f22029c50ae04f24402f87635f628aab |
| dist/latest-linux.yml | 26da3e3b3a976d3a6901788b68a370bd60f160d0223d8e3b59af085b303ba5e1 |
| dist/latest-mac.yml | 69fe473797543f10714176f84aee4ba4a87efc4be6c106ba960e5c2ec6669920 |
| dist/latest.yml | 4313954472d22210372fada0d161ea4c87b48104348f39d17889a23b3b72c99b |

## 1.14.5 - 2026-12-19

Jenny 1.14.5 improves desktop setup, gives General chats a place to work with
files, and makes long local tasks easier to run and recover. It also includes
the December reliability and security fixes through JB-216.

### Changelog

- **Desktop setup and defaults.** First run can find existing local models and
  helps you choose where to store built-in model downloads. Existing profiles
  keep their effective settings and can review and apply selected new defaults.
- **Files in General chats.** Use a private scratch workspace for files in a
  General chat. Save the files to a folder or turn the conversation into a
  project. Deleting a chat with scratch files prompts before removing them.
- **Long local tasks.** Raised default work budgets leave room for longer tasks.
  Explicit limits still apply. Progress, cancellation, and resumable stops are
  handled more consistently.
- **Appearance and Team.** Refined contrast and theme previews, added personal
  Team sprite icons and colors, and aligned Team and Project Chat timelines.
- **Reliability and security.** Tightened file, Git, shell, and fullscreen
  guards. Improved tool cancellation, approval handling, queued work,
  mid-turn control, and read-only SQLite datasets.

### Migration and qualification

- Shell configuration migrates from 63 to 64. Existing profiles retain their
  effective settings. Team membership migrates from schema 4 to 5 to store the
  optional avatar icon and color. Canonical sessions remain at 30, memory at 10,
  Desktop File access rules at 1, and the sidecar `API_VERSION` remains `2026-10-15`.
- Windows is the supported desktop platform. Linux x64 and Apple Silicon
  downloads are experimental. Back up your profile and check compatibility
  before downgrading.
- The Windows installer is unsigned. Developer ID signing and notarization are disabled for the experimental Apple Silicon build.
  Windows packaged startup and CLI diagnostics passed. Linux packaged startup passed in CI.
  Installed upgrades with an existing Windows profile and installation on Apple Silicon hardware remain unverified.
- The tagged release workflow built and verified all three platforms. [Tagged release workflow](https://github.com/SaltyPretz3l/jenny/actions/runs/50511303326)
- The separate hosted qualification workflow still reports failures also present in 1.14.3. [Hosted qualification results](https://github.com/SaltyPretz3l/jenny/actions/runs/50510937302)

### Download checksums

Published 2026-12-19 from public `74f90fc4` and private `fc7c9bc59` (tag `v1.14.5`).

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | 33eed079d1ed06196a547dfc890ff28079fa4972416b743b7e424e870c32b118 |
| dist/Jenny-Setup-x64.exe.blockmap | 86890156fbebacc930275cc0267e034d2a6bbad74a85356a96176805ad242508 |
| dist/Jenny-amd64.deb | d85b0b53c07ace55b222597d831fffde4a9f57a42d29dd688ed5a364a0d54199 |
| dist/Jenny-arm64.dmg | e92e103fdf0537fb20299618436e55648d98d9d5388d416e4d0fbda6970874e8 |
| dist/Jenny-arm64.zip | 7ff732a4dcef530f1079220237a990edeb89ee77f4d8b38f22535089f57f55a2 |
| dist/Jenny-x86_64.AppImage | ea24634ea4d39722cb59258e3c16638b6e410a2d50258ab6210bbac793a2106c |
| dist/SHA256SUMS-linux.txt | 2779e8c46070c9decca53548844198654f9f59c951a27f2548a333881cbd8dc4 |
| dist/SHA256SUMS-mac.txt | 41bec41cfc61a925d3ecd1d0215d13fa35fb243548c93e40d6966c736ab4d2b9 |
| dist/SHA256SUMS-windows.txt | 2304f0067cea181f43764aae01c215ad6032af7e10d58e03fc842077994d912b |
| dist/latest-linux.yml | 2a57053a7cad964948503f6595ea161dbb757f2fa42a25bf9e380b68de3ca3d3 |
| dist/latest-mac.yml | 8e757a6a3d42986e97ab85425391d508adef1c0881f07d13e28a0bcfadee79b2 |
| dist/latest.yml | 6e13b0c9a4f7d4da12edf61c477bbe8684c9d73f6046c0d7670e7dfe9d6cfc17 |

## 1.14.3 - 2026-12-17

Security, Team scoping, runtime reliability, and release-hygiene patch release
addressing December bug-hunt findings (`JB-109` through `JB-131`).

### Changelog

**Security & Guards**

- Tightened Team board pin validation to reject DM channels and cross-project channel messages across API contract, IPC, and board card creation.
- Hardened Git and shell path guards: `git_show` now refuses anonymous raw blob SHAs and tags, redacted diff patches split on LF only, directory scan caps are raised to 25,000 with consistent fail-closed behavior, and sensitive-path scanning covers `ag`/`diff` recursive scans, ignore-bypassing flags (`grep`/`rg -uu`, `ag -u`/`-U`), `git grep --no-index`/`--untracked`, POSIX `$'...'` (`\u`/`\U`) and brace expansions, and exact in-workspace credential filenames.
- Narrowed external and knowledge sensitive basenames to core secret names plus exact `auth.json`/`cookies` so ordinary `*secret*`/`*credentials*` docs stay readable, while allowing in-project non-dotdir `auth.json` attachments.
- Browser Use now requires user-held, non-model-acting state for fullscreen permission and entry while preserving exit bounds restoration.

**Fixes & Reliability**

- Scoped Team `Ask Jenny` actions strictly to matching `.team-conv`/`.team-shell` containers (refusing DMs and Personal chat fallback) and disabled Personal board pinning on Team panels.
- Serialized side-effecting built-in MCP server calls per workspace root with an interruptible `RLock` and locked `WorkspaceGuard` journal hooks.
- Routed `session.tool_call_cancelled` by `request_id` first so child and auxiliary turns receive cancellations, and reverted stale killing state after the foreground-command grace timeout.
- Caught `RecursionError` in the Codex CLI transport, removed `immutable=1` from read-only SQLite dataset opens, wired `request_id` and LRU eviction into `engine_liveness`, and required ASCII digits in Excel XML parsing.
- Hardened unsigned macOS release policy (`CSC_IDENTITY_AUTO_DISCOVERY=false`, workflow/sidecar signature checks) and pinned `@electron/asar` to exact `4.3.4`.

### Migration and qualification

- No schema moves: shell configuration stays at 63, canonical sessions at 30, the memory store at 10, Desktop File access rules at 1, and the sidecar `API_VERSION` stays `2026-10-15`.
- No English UI strings changed since `1.14.2`; all 18 shipped language catalogs remain in sync and pass strict validation.
- Windows installers are unsigned. Linux x64 and Apple Silicon packages remain experimental. Back up your profile before downgrading and use the verified installer for the intended version.
- All four public release jobs (Windows, Apple Silicon, Linux) were green on the build-only run (`50225514525`, after a Linux runner `ECONNRESET` retry) and the tagged run (`50310473657`). Installing on real machines remains a separate qualification.

### 1.14.3 download checksums

Published 2026-12-18 from public `193e8e17` (private `b7725661b`, tag `v1.14.3`): Windows installer,
experimental Linux AppImage and deb, and an experimental Apple Silicon DMG and zip. All
release jobs were green on the build-only run and the tagged run.

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | f10838b11c174bbf3177e9d7268fa3b6a4358d1d101ae0669375956f3e696a36 |
| dist/Jenny-Setup-x64.exe.blockmap | edc0a4701df52c9d8ae99545b3e4389232f4f0b269c04fda532db13074c41d31 |
| dist/Jenny-amd64.deb | 47fa723c27c352426fb6978619615664226f139b4d8fd5a8aa49d2b41bfb1346 |
| dist/Jenny-arm64.dmg | 900670adb83726564158e9688882feef8530a2fc104e72b4988e78614404b9b4 |
| dist/Jenny-arm64.zip | 77a5a7635b880d1eb5ec6687b77b777c745d7b321f5c48a7e2bd4aa9df84e39f |
| dist/Jenny-x86_64.AppImage | dd42ece2b907d799da19d754858e59246fdef46eece5410b2d306e9c8baf5972 |
| dist/SHA256SUMS-linux.txt | 4602c13e2bd69fc571472626b0c4535d304dbad1429ddd77e96e28ff91ac485f |
| dist/SHA256SUMS-mac.txt | 1f1a4fda766db2e9950e7306b9d3d54c146876af02732ed55c875471e04e68fb |
| dist/SHA256SUMS-windows.txt | 2d116abe4f0226278d5d32607a5c77e6148244be91f6f8b5205141137317ee72 |
| dist/latest-linux.yml | 89a371236902dd0e7ef653c9fbc371eb9c23d741024bc585c3a04592aa841cc4 |
| dist/latest-mac.yml | a7527b0eed2f163d0279a544397f1f7565ad92d5c00fdb8d11dc7ce97afef5d5 |
| dist/latest.yml | 923489ce2d10cc2139dfcd8184ad9cdb2bf3cecbe05bbc81a86f3094779f22f2 |

## 1.14.2 - 2026-12-17

Query Excel workbooks and SQLite databases directly, stop or message individual
desktop helpers mid-run, review recent setting changes with one-click undo, and
use richer right-click menus, smoother live streaming, and overlay dialogs in Team.

### Changelog

**Features**

- `dataset_inspect` and `dataset_query` now support Excel workbooks (`.xlsx`, by sheet) and read-only SQLite databases (`.sqlite`/`.db`, by table) alongside CSV, Parquet, and JSON-lines files.
- Desktop helpers now support per-helper Stop and live guidance messages with delivery receipts from the Helpers right-rail button, without cancelling sibling helpers or the parent turn.
- Changed settings includes a chronological Recent changes log with per-entry Put back undo and Clear.
- Team adds right-click context menus across channels, threads, files, pins, and sidebars, Send to Jenny on human messages, chronological work lines with smooth incremental Markdown streaming, and centered overlay dialogs for confirmations, forms, and previews.
- Performance monitoring adds an aggregate view across concurrent runs, explicit multi-slot and KV cache configuration (`kvCacheType`, `--kv-unified`, `--cache-ram`) for managed `llama-server`, and calibrated GPU memory warnings for ready managed `llama-server` models alongside NInfer.
- Stop an in-flight foreground command without cancelling the enclosing turn, and configure an optional per-turn Computer Use step limit.

**Reworks**

- Faster startup through batched session-runtime verification, coalesced status reads, skipped idle Team probes, off-critical-path compile-cache cleanup, and post-window startup span attribution.
- Reworked Board sidebar panel, bottom-right toast notifications lifted cleanly above open chat composers and approval docks, and unified squared corner radii, hover states, and tooltip surfaces across Chat, Workspace, and Team.
- Shared diff presentation unified across Chat, Workspace, Team, and Remote Control. Browser Use automatically opens the Browser drawer when Jenny opens a page and allows HTML fullscreen.

**Fixes**

- Expanded sensitive-file protection with additional credential names, `.env.{example,sample,template}` pass-through, symlink/junction resolution across parked approvals and Remote Control, closed Git/search/knowledge guard gaps, and `Allow once` hidden-contents approval for sensitive writes.
- Landed December bug-hunt fixes (`JB-047` through `JB-108`) across IPC, file access, concurrency, Team, Remote Control, and macOS release contracts, plus clearing conflicting `reasoning_effort` when disabling thinking on local models and disabling thinking for commit messages.
- Fixed an npm `EOVERRIDE` conflict on `@electron/asar`, restored primary button and accent-badge contrast, aligned chat timeline rows flush with composer edges, and centered the Jenny sprite on the rail.

### Migration and qualification

- No schema moves: shell configuration stays at 63, canonical sessions at 30, the memory store at 10, Desktop File access rules at 1, and the sidecar `API_VERSION` stays `2026-10-15`.
- Updated translations for all 18 shipped languages. The strict catalog checks passed.
- Windows installers are unsigned. Linux x64 and Apple Silicon packages remain experimental. Back up your profile before downgrading and use the verified installer for the intended version.
- All four public release jobs (Windows, Apple Silicon, Linux) were green on the build-only run (`50199779515`) and the tagged run (`50202393687`). Installing on real machines remains a separate qualification.

### 1.14.2 download checksums

Published 2026-12-17 from public `950a577c` (private `e060f160d`, cut `b6e823647`, tag `v1.14.2`): Windows installer,
experimental Linux AppImage and deb, and an experimental Apple Silicon DMG and zip. All
release jobs were green on the build-only run and the tagged run.

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | 781cfdbf4f7eff574e20320694948dc54fb2ff511c621fdb3ba5b63c09ebe78c |
| dist/Jenny-Setup-x64.exe.blockmap | 1822005a63ec98437b8032e59b4cb1bb9cda0725abd6204cd132a9877782fa5b |
| dist/Jenny-amd64.deb | 0f13c764f63bcf30602d354ecf10bdde4e4bd2d0b453442b69339b6679864246 |
| dist/Jenny-arm64.dmg | a51e4fbec7ac9c180b689363e766095472ea71171ce1cdba137a791be461e21e |
| dist/Jenny-arm64.zip | 23a04aa60ea6d1b410118b005bbeef73f9db6629edcf453838b936675dee6411 |
| dist/Jenny-x86_64.AppImage | 7a6ea17dda59405295dbd77c4e26b1afe1c0d602c5873c9106663f44999f5a68 |
| dist/SHA256SUMS-linux.txt | fc7e1d5357e47bf27b0996cceaedb4ac341619b76aa39c52d92358ada12e4fc1 |
| dist/SHA256SUMS-mac.txt | af0d62a631dadd205ec2440435f99e74bbfec88624c786a032cc5b380f42f1cc |
| dist/SHA256SUMS-windows.txt | 25da947e46ee1a38b5e5a4d2bce9fe634718cdfde340a4ac4fbeaf0ef9e58854 |
| dist/latest-linux.yml | 48c5d228e7994237a2cc8a9415fd4fdba86a0c1ae908a0e67e7cb26f9afaac07 |
| dist/latest-mac.yml | 936a0b36a555c76f2b97ec18f2ef0a68160c6e79e386f198fd1599d7ee3eb5f5 |
| dist/latest.yml | cc5454c430b0fc18fd930b7a3fc5af5dd602715d91881c10e0610acf0fc6b999 |

## 1.13.0 - 2026-12-15

Create projects from Chats, grant Jenny access to specific files and folders
outside a project, and see more of what Git and Team are doing from the workspace.

### Changelog

**Features**

- Create a project from a folder in the Chats sidebar or from a conversation's Move to project menu. Creating the project from Chats keeps your current Workspace open.
- In Settings > Permissions > File access, choose specific files and folders outside a project and set which projects can read them. The desktop file picker and saved rules make the access visible and revocable.
- The Git panel shows progress and errors during commits, explains the repository's current operation, and brings in more commit history on request.
- The Team linked-folder card shows whether your local folder and the Team copy agree, with details about file changes in the update preview.

**Reworks**

- Shared controls give Chat, Settings and Team consistent dropdowns, menus, switchers and scrollbars. File links in chat and diff cards use the interface font, and the chat terminal follows the workspace theme.
- The chat timeline keeps the latest thought and checklist current, displays finished sketches during a turn, and follows file writes in the Changes pane.

**Fixes**

- Directory-wide search skips OCR for uncached scanned PDF pages. Memory recall uses less work on repeated queries.
- Fixed Team layout, status and interaction issues, along with reliability fixes for Git, workspace tools and background runs.
- Updated `semver` for the app, updater and package builder.

### Migration and qualification

- Desktop File access rules start at schema version 1. Team linked-folder comparison snapshots advance from 1 to 2 and Jenny reads both formats. Shell configuration stays at 63, canonical sessions at 30, and the sidecar API version at `2026-10-15`.
- Windows installers are unsigned. Linux x64 and Apple Silicon packages remain experimental. Back up your profile before downgrading and use the verified installer for the intended version.
- Updated translations for all 18 shipped languages. The strict catalog checks passed.
- All four public release jobs (Windows, Apple Silicon, Linux) were green on the build-only run and the tagged run. Installing on real machines remains a separate qualification.

### 1.13.0 download checksums

Published 2026-12-15 from public `83ad4a71` (private `20a5ff31a`, tag `v1.13.0`): Windows installer,
experimental Linux AppImage and deb, and an experimental Apple Silicon DMG and zip. All four
release jobs were green on the build-only run and the tagged run.

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | f25c7d362cd719be09039c38670fcebe2c0ba939cb0bdf053ba96c7d6dbe5d32 |
| dist/Jenny-Setup-x64.exe.blockmap | 811b43c9ac964ef9cf732dd68b01a137aab20d835b0bf2ad8d46fc58a1e83adb |
| dist/Jenny-amd64.deb | 8b669b6e7ed14402feefff5c0a6289e87032fd41545906d0f6c56f4870058b5e |
| dist/Jenny-arm64.dmg | 960c789dbd7315957a17c75cc89cd90e4e4dc8a61d7f33f60fa1713f78d7ebf2 |
| dist/Jenny-arm64.zip | c9f78dfffdaad47af99bbb71e885163f03445d016e6398c55fee6dee56865042 |
| dist/Jenny-x86_64.AppImage | 13cae17dfee515a90de4ada709cb017af76316fd85264994063181b09cba08bd |
| dist/SHA256SUMS-linux.txt | 3a73615b2a0913e983432989713de13c2f2254f7680371ea9e18efdc5f2b319b |
| dist/SHA256SUMS-mac.txt | a6e6f9ef0de09691a3d294c9ea8f1e3decd8530011f5dd3337fd113707f822de |
| dist/SHA256SUMS-windows.txt | e6387dc95ba2c83e89a169f4d71ee290024c8c9f41227b9be9dd8d2807ad6354 |
| dist/latest-linux.yml | 3d7ff6ad41209d7ec2c0bd594991c71b02badc7d4229b78cd4a53a6c80369531 |
| dist/latest-mac.yml | b17ff317508006f477e7ac2451646e6139be702dc33247cac218dc10540ca0f9 |
| dist/latest.yml | e037bb74f1b45a97f7ab836dd1b5617b8f0101386d7ae8774d18ae3f70846c9e |

## 1.12.1 - 2026-12-14

Patch release: the public installers now include the add-on behind images,
scanned PDFs and dictation. Earlier public installers were built without
it, so a downloaded Jenny turned image attachments away. Builds made from
source with the add-on built were not affected.

### Changelog

**Fixes**

- The installers carry the media add-on (`resources/sidecar-media-site`: Pillow, numpy, OpenCV, onnxruntime, RapidOCR and onnx-asr). Without it a downloaded Jenny refused image attachments ("dependency_missing"), could not send video as stills, read image files for the model or pass page screenshots to a vision model, had no RapidOCR for scanned PDFs and no voice dictation, and searched memory without the numpy fast path.
- The release workflow builds the add-on for Windows, Apple Silicon and Linux, checks it, and checks the copy inside the packaged app; the release policy check refuses a packaging job without those steps. electron-builder had only warned that the folder was missing.
- The add-on builder accepts each platform's compatible wheel tags (Linux also `manylinux_2_17`/`manylinux2014`, macOS also `macosx_14_0_arm64` and `macosx_10_9_universal2`), so the Linux and Apple Silicon builds resolve the whole lock. Its manifest leaves out the placeholder files electron-builder never copies (`.gitignore`, `.gitkeep`, `.DS_Store`).

### Migration and qualification

- No schema moves: shell configuration stays at 63, canonical sessions at 30, the memory store at 10, Team schemas unchanged, and the sidecar `API_VERSION` stays `2026-10-15`; Electron and its sidecar still ship together.
- Installers are about 100 MB larger (the add-on is about 255 MB on disk on Windows).
- On a Mac, RapidOCR and dictation need macOS 14 or later (onnxruntime 1.30 publishes its Apple Silicon wheel for macOS 14 only); image attachments do not.
- Translations remain level with English (`check_i18n_catalogs.py --strict` passes).
- Gates: the full local gate (`run_ci.py`) on the cut tree passed every stage: policy, Python and JavaScript lint, mypy, the backend contract tests, 20,038 sidecar tests, the coverage ratchet, all 3,828 Node test files and the packaged Windows smoke. The packaged copy of the add-on in a local Windows build passes `check_media_site.py`, and the builder's download step resolves all 23 locked wheels for Linux x86_64 and Apple Silicon; the Linux and Apple Silicon installs themselves run first in release CI.
- Windows remains unsigned. Linux packages and the Apple Silicon build remain experimental.

### 1.12.1 download checksums

Published 2026-12-14 from public `f2e0a72a` (private `f93be6c2d`, tag `v1.12.1`): Windows installer,
experimental Linux AppImage and deb, and an experimental Apple Silicon DMG and zip, each with the
media add-on. All four release jobs were green on the build-only run and the tagged run (the macOS
job on a re-run both times, after GitHub found no macOS runner).

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | 55cb5fa0eb58059afbf05c934780bf8c57fbf347492534ddee38e9f24a61e026 |
| dist/Jenny-Setup-x64.exe.blockmap | 5c1c8d86c47b600475b07d27cbd38f79459ba7250d8aaccc4e96737ebe5cabbc |
| dist/Jenny-amd64.deb | 131cc015eb66606019f859d60b341c8210709d284c667374d43dfc8739bd6350 |
| dist/Jenny-arm64.dmg | c36c40842c77777ab081c5dbf9d17e1687d2457ee95d4800193b141887b45621 |
| dist/Jenny-arm64.zip | e79977bc273e9f7cc74f9f5cdc8be0a3cbcbbbc90c63f5fbaa52feca8b79e385 |
| dist/Jenny-x86_64.AppImage | 428881e907e6e457c34ae6378ccabe52986d432c8b7b11c451cc03abb635ca22 |
| dist/SHA256SUMS-linux.txt | f440d62bdc0510cf1975ee48d5ca8e7ad673cff9aa8dff2f04aff3b460da707d |
| dist/SHA256SUMS-mac.txt | 8ff38b32aacaf20c02897ffc489be37e722c9cc72189f161545330cb508c55d0 |
| dist/SHA256SUMS-windows.txt | 82d28f557c42defc5fd7215cc26e9b4f408f20d182ff39f0512100a6ec5138ae |
| dist/latest-linux.yml | 63bcaf49b75adf23f904f5fb19cd4f4ee5d80cfc2d4ad1daccfcc1cd62b174a2 |
| dist/latest-mac.yml | 6a4408790056797f65c35325c3fcf859c2b4b2ee0d6b21c2776d3c8321f7e544 |
| dist/latest.yml | 452ef2f5827302e97a7ce0008ff455e423737a7854882e10a40ea9b6b6309823 |

## 1.12.0 - 2026-12-14

Everything landed since 1.11.3, through private `main` on 2026-12-14, and
the first published release since 1.11.2: it also carries the 1.11.3 fixes
listed below, which were never published as a download of their own. The
headlines: Jenny starts working before the model has loaded, a new first-run
sheet picks where replies come from, and long chats and long turns are much
faster. The model can now query large data files, see video as stills, and
keep its edits clear of a project's credentials and key files. Also new:
question cards and Jenny's checklist redone, per-chat Git worktrees, a
Changed settings page, GPU use in the Performance panel, a local helper
role, and the first part of project commands on a team host. A
security bug hunt was fixed in full, and all 18 languages are level with
English again.

### Changelog

**Features**

- Data file queries (row 238): two read-only tools, `dataset_inspect` and `dataset_query`, let the model look at and query CSV, TSV, Parquet and JSON-lines files in a project with one SQL `SELECT` at a time, through an embedded DuckDB engine that streams from disk, so a file can be far larger than memory. On by default on Windows (Settings > Tools > Files > Data file queries; `JENNY_ENABLE_TOOLS_DATASET=0` turns it off); the Limits page gains a time limit, a memory cap and a disk spill for one query. The first data query after installing or upgrading sets up Jenny's Python runtime from the bundled wheels, now about 94 MB with DuckDB, which can take up to ten minutes (about 20 seconds on a fast PC); later queries reuse it.
- First-run sheet (row 191): one sheet over Chat replaces the accept screen and the setup checklist, with "How Jenny works" beside "Where replies come from": Ollama, Jenny's built-in engine, or a server on your network. The built-in engine offers the largest model that fits your graphics memory, from three Gemma 4 sizes up to Qwen3.8 27B. Under Local only, Ollama install and pull refuse. Chat's no-model screen offers "Set up a model".
- Video attachments (row 143): a picked or dropped video (mp4, m4v, mov, webm, mkv; up to 200 MB and two hours) is sent as eight stills with a note naming the video and its length; its sound is not sent. In the message box a video shows its first still and length, a sent audio clip gets Jenny's own player, and a sent video opens the viewer on its stills. Files the chosen model cannot take are greyed with the reason, and a model switch repaints them. Kill switch `JENNY_ENABLE_MEDIA_ATTACHMENTS=0`.
- Per-chat Git worktrees (row 237): a chat can work in a Git worktree of its project, including one made outside Jenny with `git worktree add`. The Session column's Branch row switches worktree (with Undo), the switch holds mid-turn, and a missing worktree offers a way back.
- Question cards redone (row 243): a full-width list with descriptions, tags and a Recommended pill, number keys, an Other row, and Submit that waits for every required question. Typing while a card waits sends your picks with the text as a note, and an answered card folds to a one-line stamp. Options up to 240 characters, refused rather than cut when longer. Jenny's checklist shows each step as to do, now, paused or done (no more forever-pulsing "Now"), with a done/total count and a small progress bar.
- Changed settings (row 202): a page under Settings > Readiness lists every setting that differs from its default, with a link to it, a put-back arrow, Copy as text and Reset all.
- GPU use in the Session column's Performance panel (row 187): the programs using the GPU, and per loaded local model its memory split into weights, context and other.
- Local helper in Settings (row 179): Settings > Models > Model roles gains a local helper role, each cloud provider's helper list offers "Local helper", and Tools > Subagents can allow it. A task set to the helper fails plainly when the helper is not ready and never falls back to the paid chat model.
- Team project commands, first part (row 145): Settings > Team > Project commands gains "Let Jenny run commands in team projects" for the host owner, a Commands section on each project page for its admins, and the approval card and live output line they will use. Commands will run in a locked Docker box on the host with no internet, on a copy of the project's files, and a person allows every command, every time. Commands do not run on a team host in this release yet; that arrives with the run path in a later release.
- Credentials and key files stay out of the model's reach (row 214): read and search tools refuse or skip a project's `.env`, private keys and credentials folders (and say how many they skipped), as does the context Jenny adds herself; a write to such a file shows "Contents hidden (sensitive file)" in the approval card and Changes; and the command sandbox leaves those files out of its copy. Kill switches `JENNY_ENABLE_SENSITIVE_PATH_GUARD=0` and `JENNY_ENABLE_SANDBOX_OMIT_SENSITIVE=0`.
- Command sandbox by default on new profiles: a new profile starts with commands in the Docker sandbox when Docker answers; an existing profile is asked once, in a toast, and keeps its setting otherwise. An "Always allow" rule for a command now applies only where commands ran when it was given (this computer, isolated copy or synced workspace). Kill switch `JENNY_ENABLE_SANDBOX_DEFAULT_ON=0`.
- Fewer approval cards: a `cd` into the project, `findstr`, `git grep`, `git merge-base`, `git worktree list` and `--version` checks run without one, "Always allow" on a pytest, unittest or `node --test` run covers that runner with any arguments, and browser use opens a local server the chat itself started without a new-site card.
- Model tools: a project's `AGENTS.md` is read when it has no `agentj.md` (the Instructions dialog shows it read-only); after `edit_file` or `write_file` saves a Python or JSON file that no longer parses, the result says where (`JENNY_ENABLE_EDIT_SYNTAX_CHECK=0`); a tool result cut for length keeps its full text in `.jenny/tool-results/` for `read_file`; and the model gets `.jenny/scratch/` for its own scratch files, swept after seven days or past 256 MiB, with Storage usage showing the rest of `.jenny/`.
- Remote Control phone page: a richer chat view with a read-only list of the files a chat changed, copy reply, jump to latest, the chat's images and audio, and live thinking while the phone is connected.

**Reworks**

- Startup no longer waits for the model (row 233): chats, Team, Remote Control and Settings are ready in about a second and a half while the model keeps loading; cloud and team sends go at once, and local sends wait in the outbox until the model is in. A Settings change saved during a load says so if it could not be applied. Kill switch `JENNY_ENABLE_DECOUPLED_STARTUP_LOAD=0`.
- Faster app (row 236): lazy stylesheets and screens at boot, long chats reopen at their newest messages first (`JENNY_ENABLE_CHAT_TAIL_FIRST_REOPEN=0` mounts them whole), a chat you come back to opens where you left it, faster file preview, search and memory recall, change pictures, tool start, and IDE git, outline, language-server and debug-console work. Large file backups are stored compressed.
- Long turns stay quick (row 239): a turn with a thousand tool rows renders several times faster, typing on it no longer restyles the page, and a large Preview no longer stalls each streamed chunk.
- Leaner prompts (row 234): a local coding turn's system prompt is about 60% shorter, and the prompt cache holds across turns, approvals and the context preview on every engine. On the Claude API route the full tool list is sent every turn to keep the cache (`JENNY_ENABLE_API_FIXED_TOOL_LIST=0`).
- Small context windows (row 242): below a 64K window, situational tools wait behind `tool_search` until they fit, so a long tool turn no longer compacts at nearly every step. Kill switch `JENNY_ENABLE_SMALL_WINDOW_TOOL_TRIM=0`.
- The thinking tray: the live thought opens by default, sits above the tool rows under its own Last thought heading, spans the chat width, and earlier thoughts stay readable in order in the Thinking view.
- The Changes panel's This chat view shows inline diffs like Working tree, with slim turn headers, Undo and Redo, and a step picker for a file edited several times in one turn.
- Models: downloaded llama-server models are listed, with their effort controls, before one is loaded, and Move and Add put a model in Jenny's models folder, never in the first library folder.
- Team: project Settings in six groups shown one at a time (row 231); Team conversations read at Local Chat size with diagrams, sketches and math rendered, a clickable project name, the default channel named `# general`, and a foldable GPUs list (row 240).

**Fixes**

- Stuck tool loops: repeating patterns of up to four calls and long directory walks are caught; a local model that only reads for a long run is asked to report (`JENNY_ENABLE_EXPLORATION_CHECKPOINT=0`); a stalled reply can be retried again after progress.
- Compaction: a mid-task summary is kept even when it covers none of the turn's calls, the compaction point leaves room for the real tool schemas on a small window, and a summary no longer starts with an echo of the request.
- Approvals and paused turns: a turn's own `git init` no longer cancels its next approval (a turn stopped for that reason offers Continue); a resource wait after a long read can pause instead of failing; a turn whose limits changed while paused says so plainly; Undo restores a large file a turn edited twice.
- A reply interrupted by a restart shows as "Interrupted by a restart" with Discard; background test runs show the test viewer on their row; Jenny records how the previous run ended, and a console signal inside a command no longer reaches Jenny.
- Qwen-family tool-call markup no longer shows raw in the live reply; a chat title no longer leaks the model's planning text; screenshots in a long turn no longer break the prompt cache.
- Commands: a plain `git diff` failure hints `--no-ext-diff`, `git_show` pages long files, cmd.exe caret and pipe mistakes get a hint, git commit, merge, rebase and push wait up to 300 seconds, and approved test suites keep the repository's own git settings. A workspace path with a space prints whole in tool output, and a missing path outside the project says "outside the workspace". The managed Python runtime skips its 24-second check on restart when nothing changed.
- Knowledge folders show in Settings > Tools, greyed with a reason when no project chat is open; pairing QR pictures draw after an editor has opened; Settings > Appearance works after the IDE has loaded; pinned Scratchpad tabs return after a restart; Discard All discards every changed open file.
- Layout: the composer row no longer runs past Send, the Changes header stays under the drawer controls, the model-load clock stays whole beside a long model name, the gap above the Chats list is gone, and follow-up cards dock after the reply.
- Long uptime: old records, idle timers, database journals and a team host's log stay bounded (`JENNY_TEAM_HOST_LOG=0` stops the host log file). Team: a folder import also leaves out dependency and build folders when Git answers, Escape closes the Delete confirm, and composer, approval menu and narrow-width layouts hold.
- Security fixes from an internal bug hunt: an MCP server test asks in a native dialog first; tighter checks on moving, editing and suggesting changes to credential files, on attachment and archive paths, on synced write-back, on dependency preparation and on `tool_search`; Remote Control pairing, revocation and uploads are tightened; a phone leaving no longer closes Desktop's team view.
- Translations: all 18 languages are level with English again.

### Migration and qualification

- Shell configuration moves from 62 to 63 (`commandSandbox.intro`: a new profile may start in the command sandbox; an existing profile keeps its setting and is offered the choice once). Tool permission documents move from schema 2 to 3: a saved command rule is stamped once with where commands ran under the profile's setting. On a team host, the Team audit log moves from 7 to 8 and the project audit log from 4 to 5 (project command records); the new command and dependency stores start at version 1; the channel schema and rules file are unchanged. Canonical sessions stay at 30 (a chat's worktree is an optional field, no version move), the memory store stays at 10, and the sidecar `API_VERSION` stays `2026-10-15`; Electron and its sidecar still ship together.
- File backups over 256 KiB are now stored compressed (`.bak.gz`); an older Jenny cannot restore those.
- New default-on flags with kill switches (each as `JENNY_ENABLE_<KEY>=0`): `TOOLS_DATASET`, `DECOUPLED_STARTUP_LOAD`, `CHAT_TAIL_FIRST_REOPEN`, `VECTOR_MATRIX_CACHE`, `BACKUP_GZIP`, `CHANGE_PICTURES_PARALLEL_CAPTURE`, `EXPLORATION_CHECKPOINT`, `SMALL_WINDOW_TOOL_TRIM`, `API_FIXED_TOOL_LIST`, `CHATGPT_TRAILING_TURN_CONTEXT`, `EDIT_SYNTAX_CHECK`, `SENSITIVE_PATH_GUARD`, `SANDBOX_OMIT_SENSITIVE` and `SANDBOX_DEFAULT_ON`. Retired: 37 flags whose behaviour is now always on (among them `FETCH_MAIN_CONTENT` and `GREP_GROUPED_OUTPUT`); their environment names are accepted and ignored until 2.1.0.
- Translations remain level with English (`check_i18n_catalogs.py --strict` passes).
- Gates: the full local gate (`run_ci.py`) on the cut tree passed policy, Python and JavaScript lint, mypy, the backend contract tests, 20,032 sidecar tests and the packaged Windows smoke, and 3,827 of 3,828 Node test files; the one red file was a layout test reading an animation mid-way, fixed after the run and passing 10 of 10. Before the cut the boot import graph was brought back under its ceiling (375 modules).
- Windows remains unsigned. Linux packages and the Apple Silicon build remain experimental.

### 1.12.0 download checksums

Published 2026-12-14 from public `42363c97` (private `af4de990e`, tag `v1.12.0`): Windows installer,
experimental Linux AppImage and deb, and an experimental Apple Silicon DMG and zip. All four
release jobs were green on the build-only run and the tagged run.

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | 7616f837876fd09c0d3526e19aba7408a2dda4ebc1757e699565792cb9d9b63d |
| dist/Jenny-Setup-x64.exe.blockmap | a8f4b5bdee2142d277ea61636d177a1fd3f965725f1e348bba58600b1bceaab0 |
| dist/Jenny-amd64.deb | 5fddf1387eb4cf5ce68f086d3ab66e8be2957bda5b97c584f5a12e8b06360542 |
| dist/Jenny-arm64.dmg | 0c95f100d54de46b8c4664dcffd8d03492c5b9b4f2595f981dac4e8432c41880 |
| dist/Jenny-arm64.zip | fd95ca199d119e1a13dfc33476e87c8dbfea5d3b7aa3309d3cd2c915ef91b219 |
| dist/Jenny-x86_64.AppImage | 99180c9aa97af7902ee52ef3bd0684484916f126c58be78d36f68eb6ae9aaa09 |
| dist/SHA256SUMS-linux.txt | c039c7d134a7286dab8d827ac09a5dc0a2c3352264535959ce4ee59476e98285 |
| dist/SHA256SUMS-mac.txt | d1ba9e03389457cd3aa803bb375bb181278c5c03045b9573bf25b56ee3611d26 |
| dist/SHA256SUMS-windows.txt | 74befc25832a907ad666422eac833f89d63cb519b7f3a0c2d7d3ff236395ef0f |
| dist/latest-linux.yml | 1a78254a0f7d39d950eb3ccba265bc86a3b10dd176cc67bba2c44093bd9be164 |
| dist/latest-mac.yml | ee465cd1647f75c3d842398b12d0dde419a1cecc198db7034fb5d44b066d499e |
| dist/latest.yml | 20d5dbbcf649d8c791f08bfecd2f19abc6bfd4df75da7f9bfdb90d36229f0aa5 |

## 1.11.3 - 2026-12-09

Patch release carrying security updates for shipped and build dependencies
(clearing every open Dependabot alert on the public repository) alongside
stability, work-budget and vision fixes landed on `main` right after 1.11.2.

### Changelog

**Fixes**

- Dependency security updates across desktop, sidecar and hosted locks: `dompurify` 3.5.1, `fast-uri` 3.1.9, `anyio` 4.15.1, `certifi` 2026.10.23, `filelock` 4.4.2 (preserving the lock-file pathname on Windows so contended workspace-store locks keep inode identity), and `setuptools` 84.2.1, plus dev/build toolchain updates (`cross-spawn` 7.1.2, `tar` 8.1.6, `undici` 6.29.2/7.30.5, `source-map-js` 1.3.0, `glob` 14.0.9, `minimatch` 11.0.12, `brace-expansion` 2.1.8/5.1.4).
- Work budgets: shell-config v62 clears stale budget overrides saved below the current defaults once on upgrade, and resumed turns widen their tool budget like fresh turns.
- Unresponsive-window recovery waits a bounded 45-second grace period and cancels shutdown if the window recovers; large Everything-view turns cap pretext layout measurement, keep settled tool rows intact across timeline morphs, and budget code highlighting to avoid main-thread stalls.
- Vision: accept phone JPEGs carrying a Multi-Picture (MPO) HDR gain map, budgeting frames and pixels on the primary picture.
- Steady-line rendering skips elided-note markup when reading plain unit text.

### Migration and qualification

- Shell configuration moves from 61 to 62 (clears stale per-turn, per-session, task and wall-clock work-budget overrides in `[original default, current default)` once on upgrade). Canonical sessions stay at 30, the memory store stays at 10, Team schemas are unchanged, and sidecar `API_VERSION` stays `2026-10-15`; Electron and its sidecar still ship together.
- Translations remain level with English (`check_i18n_catalogs.py --strict` passes).
- Security and compatibility checks: `npm ci`, `npm audit` and `npm audit --omit=dev` (0 vulnerabilities), `npm run lint`, fresh venv `--require-hashes` installs, cross-platform wheel hash verification (`manylinux` x86_64 and `macosx_11_0_arm64`), `check_python_runtime_bundle.py`, and `npm run test:dist` pass on the cut tree.
- Windows remains unsigned. Linux packages and the Apple Silicon build remain experimental.

## 1.11.2 - 2026-12-09

Everything landed since 1.9.1, through private `main` on 2026-12-09. Three
headlines. First, Team becomes a place to work together: a Project Chat is a
room where members talk to each other and call Jenny in with `@Jenny` or Ask
Jenny, with side-threads, a shared Next up queue, a project Brief and
Decisions that Jenny reads, approvals a teammate can review or send back with
guidance, a Changes tab with safe Revert, one search, and `@Jenny` in
channels. Joining a team takes a short pairing code or a QR picture, and a
whole folder can be imported into a team project. Second, the Workspace gets
real toolchains: a per-project environment, build targets from CMake, Cargo,
npm and the rest in a status-bar picker, language servers in the editor, a
debugger, and dev containers, all found on your PC and never downloaded; the
agent's own code checks now ask the same language servers. Third, Remote
Control: your own phone can use the Jenny running on your PC, over
Tailscale, your own private HTTPS address or home Wi-Fi, to read chats,
send and steer turns and answer what Jenny is waiting on, while chats,
files and keys stay on the PC. Around them: context compaction rebuilt
around one trigger and one Context inspector, much higher work budgets with
a "No limit" choice, daily briefs in team channels, a
quieter Chat room with the permission card docked above the message box, a
rebuilt health popover, audio attachments for models that hear, a model on
release day straight from the Library, cost controls for the Claude API
route, approvals that wait for you across restarts, and the option to keep
Jenny's profile and models off the system drive.

### Changelog

**Features**

- Team Project Chats: plain Enter talks to your teammates; `@Jenny`, Ask Jenny or Ctrl+Enter asks Jenny, who sees who said what. Turns wait in one shared Next up queue anyone can see, with typing shown and no driver seat. Mention a teammate, edit or delete a message, react, attach files, and open a side-thread on any message, prompt, turn, plan or approval, then bring it into the chat. A reader stays read-only and can reply in `#project`.
- `@Jenny` in channels: in `#team`, custom channels, `#project` and project sub-channels a writer can ask Jenny, who answers in a thread and says what she read and whose PC ran the turn. She reads only that thread or a short recent window (plus the project's files, read-only, in project channels), never reads a channel by herself, and is not offered in direct conversations. Continue in Project Chat carries the thread over. A project can have up to 16 sub-channels and an opt-in milestone pulse (off by default). When no shared GPU can answer, `@Jenny` and Catch me up say why. Kill switch `JENNY_ENABLE_TEAM_CHANNEL_JENNY=0`.
- Remote Control (off until you turn it on in Settings > Remote Control): pair up to five phones with a QR picture or an 8-character code that works once for three minutes, and use the phone page to browse your chats and projects, send a prompt, steer, stop, pause or resume a turn, attach photos, files and voice notes, switch the model and the safe run modes (Ask, Plan, Plan Plus), and answer approvals, questions and plans, including ones parked while you were away. A phone can never set an Always allow rule, raise the run mode to Auto, start computer use, change Settings or see a locked chat. The phone reaches the PC over Tailscale (Jenny only reads its status and refuses Funnel), your own private HTTPS address, or one home Wi-Fi address you choose (unencrypted, and the page says so). With Team on, the phone also reaches your channels, Project Chats, direct conversations and one-off team approvals. An optional tray icon with close-to-tray, and opt-in phone alerts (Web Push or your own webhook) that carry no prompt, reply or file path. While it is off or Force local is on, nothing listens. Kill switch `JENNY_ENABLE_REMOTE_CONTROL=0`.
- Daily briefs in team channels: the team owner (on `#team` and custom channels) or a project admin (on project channels) can set one daily brief per channel: a time and days, what it covers, a model and the PC it runs on. Jenny posts it with what she read and whose PC wrote it; every source must be readable by everyone in the channel, checked at save and at each run. A missed or failed brief is one quiet line with Run now and is never retried by itself. Kill switch `JENNY_ENABLE_TEAM_CHANNEL_BRIEFS=0`.
- The channel box gets the Project Chat controls: the model pill (each change is shown in the channel), the Tools chip and Ask Jenny.
- Shared project brain: each team project has an editable Brief and a curated list of Decisions (up to 30) on its page, which Jenny reads in Project Chats and project channels and nowhere else. Save as decision from a message; Catch me up gives you a private recap of a chat, channel or thread. Kill switch `JENNY_ENABLE_TEAM_PROJECT_BRAIN=0`.
- Collaborative approvals: Deny with guidance, which Jenny reads in the same turn; Ask a teammate with a note; and a per-project review policy set by an admin: Second Eyes (a second writer must approve; it pauses Always allowed rules and fails closed with fewer than two writers), protected paths, how long a waiting approval is kept, and the project's model. A waiting approval releases the shared GPU, survives a host restart for up to 7 days, re-checks the file before it resumes, and keeps an Allow as "waiting for a team GPU" with Resume now.
- Team files and changes: every file Jenny or a member changes keeps a pre-edit copy (up to 512 MiB per project). The Changes tab in a Project Chat shows who asked and who allowed each change, its diff, and Revert while the file still holds that change. An approval card warns when someone else changed the same file, and Allow re-checks it. The Files tab can edit a file in place, make a new text file, and take a single upload or a drop.
- Project hub: a live project Home beside project Settings; chats can be marked with a status, pinned, and folded under Resolved; one search covers channels, Project Chats, decisions and file names; links between chats, files, boards and decisions show as chips that land on the linked message; Pin to board puts a chat on the project board.
- Team "Always allowed" rules work with project files on: a project admin's rule answers a typed write or edit inside the project without a card, matching project-relative paths only. The "Always allow" choice beside Allow is back.
- Import a folder into a team project: a preview, then the whole folder goes up behind one progress line, optionally leaving out what `.gitignore` ignores. Your PC remembers the folder, and "Update from my folder" adds and updates files one way, leaves a file changed on the team alone and never deletes. The host owner picks Standard or Large project storage, and a project admin can let a project carry `.github` and `.vscode`.
- Joining a team on one network: the host shows a short pairing code for under ten minutes, and the invite comes as a QR picture and a link with one Join box. The host page explains the firewall and gives the one command to copy.
- Team conversations read like the local chat: a waiting approval is answered in a dock above the message box ("1 of N"), Jenny's steps are quiet lines in her turn under a heading that folds, the work panel is a column beside the chat, and a member's answer is a note on its step. The Team list resizes, hides and folds, marks a waiting approval with the pending dot and a count, People opens a message, and search finds names first.
- Workspace project environment: a project's `.env`, a venv, `vcvarsall.bat` or a setup script is captured once, after you trust it, and applied to the terminal, Run tasks, the test runner and agent commands (including the Docker sandbox). A status-bar item shows it. Kill switch `JENNY_ENABLE_PROJECT_ENV=0`.
- Build targets: Jenny finds targets from CMake presets and the CMake File API (after your own configure), Cargo, npm workspaces, `pyproject`, justfiles and `.vscode/tasks.json`. Pick one from the status bar or with Ctrl+Shift+B to build, then run; compiler errors land in Problems. The agent gets a read-only `list_build_targets` tool and runs the commands through `run_command`.
- Language servers in the editor: errors as you type, hover, completion, go to definition, references, formatting, quick fixes, a rename across files with a per-file confirm and Undo, `#` project symbol search, the Outline and breadcrumbs. Servers are found on your PATH or in the project, never downloaded, and run only after you answer "Let language tools run in this project?". Settings > Editor > Language servers lists them. Kill switch `JENNY_ENABLE_IDE_LSP=0`.
- Debugger: a Debug tab beside Run with step buttons, call stack, variables, watches and a console; breakpoints from the gutter or F9, kept per project; F5, Shift+F5, F10, F11 and Shift+F11. Debug a CMake executable, a Cargo binary or a `launch.json` entry after its build. debugpy, lldb-dap and gdb are found on your PC; Node uses Jenny's own adapter. Kill switch `JENNY_ENABLE_IDE_DEBUG=0`.
- Dev containers: a project with a `devcontainer.json` opens in its container from the status bar after you confirm the config; the terminal, Run tasks, tests, language servers and the debugger then run inside it, and agent commands too behind their own switch. Uses your installed `devcontainer` CLI and Docker. Kill switch `JENNY_ENABLE_DEVCONTAINER=0`.
- Settings > Editor lists the tools on this PC with the command to install a missing one, and the status bar says when the open project lacks one. Kill switch `JENNY_ENABLE_IDE_SETUP_CHECK=0`.
- The agent's code checks use the editor's language servers: the `lsp` tool covers C, C++ and Rust as well as Python, TypeScript and JavaScript, and an `edit_file` or `write_file` result lists the written file's errors. Both are offered only in a project whose language tools you allowed. Kill switch for the edit errors `JENNY_ENABLE_LSP_EDIT_DIAGNOSTICS=0`.
- Approvals that wait: a card nobody answers waits for you for up to 7 days and across restarts instead of timing out, and a late Allow continues the turn. Kill switch `JENNY_ENABLE_DEFERRED_APPROVALS=0`.
- Audio attachments: a model that can hear takes an audio file in the composer; the attach menu offers what the loaded model can take, and a model without audio refuses with a reason. Kill switch `JENNY_ENABLE_MEDIA_ATTACHMENTS=0`.
- A new model on release day: get a model from Hugging Face in the Library (a running model keeps its row), quant-per-folder layouts are found, an unsupported-model failure offers a newer llama.cpp build from a fetched catalog, Tune works before the first load, "Extra arguments" passes your own launch options, and the context ceiling rises to 1,048,576. Get drafter and Get vision can look a file up on Hugging Face.
- Claude through your API key: a 1-hour prompt cache, compaction at 200,000 tokens, "Summarize at" in Tune, Credit left as a running estimate with a low-credit warning and "Out of API credit" with Open Console, and estimated spend in Usage and the context meter.
- Storage off the system drive: Jenny's profile can live in another folder (`JENNY_PROFILE_DIR`), and models, engines and runtimes in a folder of their own (shown in storage usage, and an opt-in in the uninstall assistant).
- Browser use shows what it does: a gliding Jenny cursor, a cue for each step, an amber spotlight while a step waits for approval and a thin frame around the page, drawn where the model never sees them. "Show action cues" in the panel's More menu turns them off.
- Boards export as a JSON Canvas file (`.canvas`), and Import board reads one.
- `fetch_url` returns a page's main text as Markdown. Kill switch `JENNY_ENABLE_FETCH_MAIN_CONTENT=0`.
- Leaner code search: `grep_search` lists matches under one line per file. Kill switch `JENNY_ENABLE_GREP_GROUPED_OUTPUT=0`.

**Reworks**

- Context compaction rebuilt: one saved compaction path and one trigger formula with honest counts, so the context meter, the divider and the summary agree. The filter that dropped tool schemas under pressure is gone (every tool stays offered and compaction is the one answer), a chat reopened after a long pause trims old tool output instead of summarising, OpenAI routes send a per-conversation prompt-cache key, and the Session column has one Context inspector that the ring opens. The History scope setting is retired. Kill switches `JENNY_ENABLE_CONTEXT_COLD_TRIM=0` and `JENNY_ENABLE_PROMPT_CACHE_KEY=0`.
- Work budgets are much higher on local and cloud engines (for example 300 chat rounds and 500 tool calls per turn), each with a "No limit" choice (a high finite ceiling) and still lowerable; helper rounds are one setting for local and cloud. A long turn keeps more of its saved steps when resumed.
- Tool-run rows patch in place without flicker, and the side panel's file preview bar matches the panel.
- Quiet Chat room: a running turn only adds lines at its end, the permission card docks above the message box, Session docks beside a detail pane, Context reads against the whole window, Changes shows old and new line numbers, Background tasks show output in the row, and Memory and Instructions open as dialogs in Chat that read as one window.
- Chat's right-hand side is a permanent icon rail and one drawer (compact or wide) that opens only when you ask; other panels badge their icon. Session becomes a hub with the project, run mode, a Context bar with Summarize and a Performance grid.
- The title-bar health popover is rebuilt: the model with a state badge, a hint line, small model actions, a live graphics memory bar and Technical details behind a fold. It updates in place, so a selection or an open fold survives.
- The thinking row stays calm at high speed: a sentence holds at reading pace, the word "Thinking" carries the pulse, and hovering the live reasoning pauses its scroll.
- Model loads have one owner: the latest request wins, a replaced load is told so, a server stops before the next starts, and llama-server remembers memory plans. With every layer on the GPU, llama-server reads weights with direct I/O, which makes switching models faster.
- Startup: the backend starts when the page commits, the first window fades in sooner, and the packaged Windows sidecar is a folder checked on every launch.
- Local helpers give longer answers, up to 8,000 characters. A cloud helper's answer cut at its budget arrives marked as cut.
- The IDE change bars are redrawn and work in split view, ignore git-ignored files, and open their peek only on a left click.
- Small visual fixes: "Records this launch" no longer wraps, and scheduled checks show the Daybook text apart, no Turn off on a finished one-off, and no raw JSON.

**Fixes**

- Long turns no longer run out of tool and model-call admissions.
- An Ollama tool stream keeps its call ids when a truncated call is dropped.
- Session performance figures stay steady across tool calls, and the context ring updates in place.
- A cloud chat no longer leaves the next launch with "Model failed to load"; a Default chat runs on the model loaded on this PC.
- A first turn keeps its mid-turn summary; a tool-calling step is counted once in the reliability rate.
- A chat reopened mid-answer keeps its live answer; chat scroll follows through a nudge and side panels keep your place.
- Jenny refuses a tool call that would end Jenny itself (for example ending every `python.exe`), and the sandbox's memory note says how to start a program outside it.
- The updater cancels a download that stalls for two minutes so it can be retried, an AppImage in a read-only folder gets the release page instead, and a failed re-check no longer shows old notes.
- Settings saves ride out a file another program has locked, and say so when they cannot.
- The Tune drawer refuses a decimal or out-of-range value instead of saving the default; a chat moved between projects keeps its date and leaves the old project's searches; a helper no longer returns a blank report after waiting on a card nobody saw.
- Hugging Face downloads of small files work again; the Models page no longer shows a Renderer Error toast from the lookup.
- Linux: Jenny picks the keyring on a desktop Electron does not know, says whether the keyring is missing or locked, and a team host outside Docker names a missing Python.
- Team: the open items from the 1.9.1 live runs, a turn keeps all it said, an answered question is a note on its step, and a deleted workspace folder is skipped at startup instead of logged as a crash.

### Migration and qualification

- Canonical sessions move from schema 29 to 30: the new `team_message` row and a conversation's team status and pin; older stores are upgraded on first start. The Team channel schema moves from 3 to 5 (project sub-channels, then the channel's Jenny settings and their log), the Team rules file from 1 to 2 (a rule set before this release allows nothing until a project admin confirms it on the project page), and the Team audit log from 5 to 7 (pairing records, then brief records). New Team stores start at version 1 (threads, project brain, pre-edit copies, the runner, parked approvals and channel briefs), the project policy file at 2 (a version-1 file is read as carrying no extra names), and message links at 2. Usage history moves from 2 to 3 and the usage rollup from 1 to 2 for the prompt-cache counters, rewritten on load. The semantic catalog moves from 3 to 4 and re-chunks code files at definition boundaries on its next scan. Shell configuration moves from 60 to 61 (the `remoteControl` block, off by default). Remote Control keeps its paired phones under fresh secure-store keys and speaks its own closed protocol at version 1. The memory store stays at 10. The sidecar `API_VERSION` stays `2026-10-15`; Electron and its sidecar still ship together.
- New default-on flags with kill switches (each as `JENNY_ENABLE_<KEY>=0`): `DEFERRED_APPROVALS`, `MEDIA_ATTACHMENTS`, `FETCH_MAIN_CONTENT`, `GREP_GROUPED_OUTPUT`, `PROJECT_ENV`, `IDE_LSP`, `IDE_DEBUG`, `DEVCONTAINER`, `IDE_SETUP_CHECK`, `LSP_EDIT_DIAGNOSTICS`, `API_TRAILING_TURN_CONTEXT`, `BOOT_LOAD_TIMER`, `CONTEXT_COLD_TRIM`, `PROMPT_CACHE_KEY`, `REMOTE_CONTROL` (a kill switch only: Remote Control itself stays off until turned on in Settings), and on a team host `TEAM_COLLAB` (turns off the durable approval wait, pre-edit copies and chat statuses; the review policy stays enforced), `TEAM_CHANNEL_JENNY`, `TEAM_PROJECT_BRAIN` and `TEAM_CHANNEL_BRIEFS`. Retired: `COMPACTION_MICRO_FIRST` (compaction has one path now).
- Translation: a top-up before the cut brought all 18 languages level with English (547 key families); `check_i18n_catalogs.py --strict` passes.
- Full local CI gate (`run_ci.py`): on a fresh checkout before the cut 8/9 (two Node tests assumed build outputs a long-lived checkout has); the pre-cut audit also found the release workflows never built the Remote Control phone page, now built and pinned by the release policy check. On the cut tree 9/9 green (3,796 Node files) after one more fix to a test that slept a fixed time.
- Not yet covered by a person: the Team collaboration overhaul on two PCs at three widths in light and dark (one-PC, two-Jenny runs passed), the pairing code and QR join between two machines, a folder import and Update between two PCs, and a carried rule on a host upgraded from 1.9.1; the Workspace environment, targets, language servers and debugger in the real app with a real CMake configure, and a dev container with Docker; approvals that wait across a real restart; browser cues on a real model; the Claude API cost controls with a real key; audio on more than one model; the dialogs, Chat room and thinking row at the review widths; packaged one-dir sidecar launches on macOS and Linux; Remote Control on a real phone over Tailscale and home Wi-Fi, Team on the phone with two PCs, Web Push and the Linux tray; a real compaction on a local 32k model and a cached second turn on each cloud route; channel briefs between two PCs. The 1.9.0 list of owed checks still stands.
- Windows remains unsigned. Linux packages and the Apple Silicon build remain experimental.

### 1.11.2 download checksums

Published 2026-12-10 from public `e65bebf3` (private `d531e92c0`, tag `v1.11.2`): Windows installer,
experimental Linux AppImage and deb, and an experimental Apple Silicon DMG and zip. All four
release jobs were green on the build-only run and the tagged run.

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | 80ec131f8ce15f5b72cedbdf35359b0307df42716464f589b336abbc27674855 |
| dist/Jenny-Setup-x64.exe.blockmap | f63635f7b7efbe974548074ad0b115511f6580261818041d2d744a314ff1002e |
| dist/Jenny-amd64.deb | f820dac921075bfcb8f1d07f3abcb79981b3ea91f43cc4349dc5c12542b05dbb |
| dist/Jenny-arm64.dmg | 77d836ce1e031e674b735a59a1187905a42d7b8d691c7a5cb3b8a3910985cfcf |
| dist/Jenny-arm64.zip | 1175886ba597a3f67e720e2b49b8ba551610c7f05ded5e4bd7460316df6bd282 |
| dist/Jenny-x86_64.AppImage | 2e1b27d9f9f46756437ce02edae71c89fe24b9d42eef57048d3a8b84ddc17c83 |
| dist/SHA256SUMS-linux.txt | 4f08eec69f187cb031e9fcc5302b299b3d03831558a4a972d8190a4e5a2ef54a |
| dist/SHA256SUMS-mac.txt | a89fdcdfa7d6ff1c61e97283d9b00493a615ac1d96bb057da9206e298726e602 |
| dist/SHA256SUMS-windows.txt | dcbfcaf318ba6161825d70125f676d0cb451275bd76c83fe814af80a196acf7c |
| dist/latest-linux.yml | f2054b6bf74eb0e18f54c076721bc9042a187c330d0b6511ee6b6f1d1b72f533 |
| dist/latest-mac.yml | 60becb3b53bf71d10b138201b203a07a3557f619ba8c8b26d3198ac2328ffea9 |
| dist/latest.yml | f61971d3d1ee2fa1c5d7c3475df057dcd28bb377aa85e2bb4de0fdfe7acc51b8 |

## 1.9.1 - 2026-11-26

Everything landed since 1.9.0, through private `main` on 2026-11-26: a patch
release that polishes Team. The Team screens took a product review and two
real-window runs, and the fixes from both land here: the approval card has one
Allow with its choices behind a caret, a project admin's page opens on a
summary, a host export can be cancelled, model transfers say why they ended,
and the Team bar keeps Send in view at any width. Outside Team, Ctrl+F in the
browser panel finds in the page, Jenny names the programs holding graphics
memory on any Windows language, and a Default chat under a cloud engine with
no default chosen runs on this PC when it can.

### Changelog

**Features**

- Team approval card: one Allow, with the "always" choice in a menu beside it, then Deny.
- A project admin's page opens with a summary line and folds for Always allowed, Activity and Delete; a fold opens by itself when something in it needs an answer.
- Host export can be cancelled: Cancel stays live while the export runs, stops it between files and removes the folder it made.
- Ctrl+F with the focus in the browser panel finds in the page; elsewhere in Chat it stays chat search.
- A Default chat with no default chosen, while a cloud engine is active, takes the built-in default model when this PC can serve it, and the composer pill says so ("on this PC"). With nothing local to serve it, the chat stays on the cloud engine as before.
- Graphics memory: the programs holding it are named on a non-English Windows too, and each is counted on its own card, so the load check credits only what sits on the card the model loads on.

**Reworks**

- Team GPUs: Pool context length sits under Team model; the group shows when nothing is online; "Stop after it" keeps a line and Stop now until the request ends; an offline saved team model stays shown.
- Team chat density moves to Settings > Chat > Layout (greyed with its reason until a team exists). The team model privacy notice shows once per group in the Library and the model menu.
- Settings > Chat > This chat names the open chat; with no chat open its rows are disabled with the reason.
- The internet-joining confirm is two sentences, with the details behind "What this changes".

**Fixes**

- Team: Start, Join, Delete channel and edit Save come back when their call fails; a Start that finds this PC's own host coming up mid-dial reconnects at once instead of showing offline for about 40 seconds.
- Team conversations: a failed post's text returns to the composer; offline paste says why and clears when the team is back; Mark unread shows the New line; search says its scope in a direct conversation; Delete says what goes; Find's "k of n" matches its highlights; a restored plan names who accepted it.
- Team projects: Build it checks before leaving plan mode and is greyed when no shared GPU can answer; a file a turn wrote shows in the open Files column; a rule's Remove can be undone; greyed Upload, Download and Leave say why.
- Model sharing: Cancel on a transfer with data asks first; an ended offer keeps its partial receive with Dismiss and says what ended it; a model only paused PCs offer is disabled in the picker.
- Team bar and Compact chat: Send stays inside a narrow conversation (the Tools chip goes to its icon before the model pill loses its name); the send hint shows whole or not at all; times no longer wrap.
- Settings > Team: the relay token field empties after a save, the Reconnect code clears when the network changes, Decline asks first, and an update-required team can still be left.
- Smaller fixes: "You made #x" uses the name the channel was made with; disabled settings dropdowns look unavailable; a board removal names its kind in your language; the composer model menu stays below the top rail; no listener warning at start.

### Migration and qualification

- No schema, configuration or API move: shell configuration stays at 60, canonical sessions at schema 29, the memory store at 10, and the sidecar `API_VERSION` at `2026-10-15`. No new flags.
- A translation top-up brought all 18 shipped languages level with English for the new strings, with no native-speaker review.
- The candidate passed the full local CI gate on the cut tree the first time: 47 policy checks, 3,502 Node test files, 18,274 Python tests, 283 backend contracts, lint, typing, 92.5% sidecar coverage and the packaged-flow smoke. The public-export probe was clean. The real-app GUI suite and the packaged smoke in a Linux container were not run for this cut.
- Not yet covered by a person: the Team polish fixes in a two-member real-app run (one machine's live runs covered the layout faults); the graphics-memory holders on a non-English Windows. The 1.9.0 list of owed checks still stands.
- Windows remains unsigned. Linux packages and the Apple Silicon build remain experimental.

### 1.9.1 download checksums

Published 2026-11-27 from public `4a9e50cc` (private `82c89e7c5`, tag `v1.9.1`): Windows installer,
experimental Linux AppImage and deb, and an experimental Apple Silicon DMG and zip. All four
release jobs were green on the build-only run and the tagged run.

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | 5d1a824320d29be3c52a9a1817adf9d0e2d383614f1e744c33486877a101b448 |
| dist/Jenny-Setup-x64.exe.blockmap | 480dbfd21a35e4354f3ef63fe4e784be43466c7210d91588483dbdea2ef5eae1 |
| dist/Jenny-amd64.deb | d0d4eff3bbc469247e982e8a139e779a9305f535b64dfceb5c63b00cab391106 |
| dist/Jenny-arm64.dmg | a17c8f044fc6de5f9b5f2fbd7e189adc40513477c26d90ef9f8647d3579a0528 |
| dist/Jenny-arm64.zip | 961aadc81c5a9ace4aac5f314adc7067a8f0b670a617eb7e0239d3614debdf73 |
| dist/Jenny-x86_64.AppImage | a88f40a46c60acd5840b8eb9fee509fc5275d5a43b6114d9590020161a99b88c |
| dist/SHA256SUMS-linux.txt | 2f46a03036de9c9e31341c27df6853429b6eb30345c91844000bed27278828cc |
| dist/SHA256SUMS-mac.txt | 019a56d7bc7c56306f5bc9ebd8b4230d7771dbab0a8cbe87cf3acf6db30c648d |
| dist/SHA256SUMS-windows.txt | c4f2f18a7018ef4852a880c22b05bfa4c79db2baa4427c5e75266bc7d6078be4 |
| dist/latest-linux.yml | 9b8bd306afe3d861aed19811f8f1ccab1fcb57c85f2b651d176fa458d6b36786 |
| dist/latest-mac.yml | f55c644dfe83f1a24aafcc73ebb70cab52554643420be630153cba2fabd2e1d7 |
| dist/latest.yml | c892f3e90aa350d63d42581d3c4501e364c631b77e3c4d2311f987bac37b2ec8 |

## 1.9.0 - 2026-11-25

Everything landed since 1.8.7, through private `main` on 2026-11-25. Two
headlines. First, a local model can now use a desktop program: the `computer`
tool sees a window and works its mouse and keyboard in programs you grant, and a
chat's Live tab runs your project's own program beside the chat and restarts it
after Jenny changes the code. Second, one layout for every room: Chat now sits on the same workbench as
the Workspace and the Board, with Chats on the left, the chat panes in the
centre and one right-hand panel of four fixed tabs (Session, Artifacts,
Changes, Project) plus a Runs tab for everything running. A turn reads as one
steps heading over its tool work and then the answer, Settings and Models
follow one standard, and first run needs only a model. Cloud routes compact
near 90% of the window, and helpers on a cloud route finish their work,
report in full and can write in a worktree of their own. Strata joins the
local engines, and the Team review fixes harden team hosting.

### Changelog

**Features**

- Computer use (Windows): one `computer` tool lets a local vision model look at a window and use the mouse and keyboard in programs you grant. It is off in every chat until that chat's Computer switch is on; a person answers every program grant on its card; your own mouse or keyboard pauses it at once, and a Stop key ends it. Each step's result is a fresh picture, a turn has at most 60 steps, and a second changing step in one message waits until the model has looked. It is not offered in strict or paranoid safety or to a model that cannot see pictures. A small native helper (`jenny-computer`) does the capture and input. Kill switch `JENNY_ENABLE_TOOLS_COMPUTER_USE=0`.
- Live tab: a project with a confirmed run command can run its own program in its own window, shown live in the chat's right-hand stack. Jenny can look at it and restart it after changing the code (`run_view_look`, `run_view_restart`); the program is a source of its own in Runs, a model load it blocks offers to stop it, and Run warns when less graphics memory is free than the program used last time. Kill switch `JENNY_ENABLE_LIVE_RUN_VIEW=0`.
- Strata engine: Jenny finds your own Strata install, verifies its packs and runs it as a managed local engine beside llama-server and NInfer, starting with Inkling 2 Mini with vision. It has its own block in Settings > Models, a Library card and a Tune section. Kill switch `JENNY_ENABLE_STRATA=0`.
- Plans and mockups in the Thinking view: the text before a plan or a question stays in view, a mockup is drawn live in a sealed frame, plan versions read in order, and a plan cut off by Stop keeps its card and Build it.
- The model checks what it builds: a new image a command writes is named with a hint to open it, the commit card lists what was not checked, Test first runs the app when the project says how, and project notes ask for that how-to.
- Chat on the workbench: Chats on the left, the chat panes in the centre and one right-hand stack, with no panel floating over the thread. Each chat pane has one header row holding its tabs and buttons; Ctrl+Tab cycles the focused pane's tabs. Workspace and Board show the side panel in their own right-hand stack, and the dock's tab carries the chat's title and opens the chat picker. Ctrl+B and Ctrl+Alt+B fold the stacks.
- Right-hand panel as four fixed tabs, Session, Artifacts, Changes and Project (Tasks and Notes in one tab), with Runs, Terminal, Preview, Browser and Activity opening on demand. Runs lists servers, commands, helpers and tests in one place with filters and a count. Tabs past the edge are listed in the strip's menu.
- Chat turns: a turn's tool work folds under one steps heading that names the running step, approval notes sit on their step, and a finished turn ends with one outcomes line. The composer shows a run-mode line, and the jump pill names the live step.
- Settings standard: a row says why it is locked, who manages it, or that it waits for a restart; a restart bar lists what is waiting; resets and removals ask through one confirm strip; Readiness shows only what needs attention.
- Models and engines: Load only loads and "Set as default" is its own action; the default is always a model on this PC; one Model roles block; the title bar names the loaded model; a GGUF larger than the graphics card warns before it is added; the card is read only while something is watching.
- Cloud helpers: on a cloud route a helper gets 60 steps and the parent reads up to 16,000 characters of each answer. A helper task in write mode edits in a git worktree of its own and is kept on a `jenny-helper/` branch when it changed something (Auto, a project folder; kill switch `JENNY_ENABLE_HELPER_WORKTREES=0`).
- On Auto, Python in the project folder and deleting a file the same turn wrote run without a card (outside paranoid safety and strict auto-run). The delete still goes to `.jenny/trash`.
- A vision model sees the first image or chart its own `read_file` or `python_execute` call returns.
- `jenny_status` reports how full the chat's context is. The browser tool gets a wait action and more keys for press. A command card for a dev server or watcher offers Copy only, and the model is told to start it in the background.
- The empty chat's no-model hint offers your own API key beside ChatGPT sign-in. A single chat message may carry up to 1 MiB (was 256 KiB).
- Board toolbar tools that do not fit go into a More menu; a chat card on a personal board opens in the Board's chat column; Ctrl+7 opens the Board.

**Reworks**

- Compaction on cloud routes: with the provider's own count, compaction fires near 90% of the window, leaving room for the reply, instead of at the padded estimate. Anthropic counts the prompt exactly, sizes each reply to the room left, and recovers from a context-overflow refusal by compacting and resending. One trim mid-turn, then a summary, and the context ring shows the real trigger.
- First run: a model route alone completes setup; the workspace folder is optional. The first-run dialog waits for the startup curtain, setup no longer jumps to Home, and Reset onboarding reopens first run in place.
- Thinking text keeps its paragraph and code repairs while it streams, and code in it keeps every character.
- Removed four default-off features that never shipped enabled (the agent executor wrapper and task lifecycle, MCP resource tools, the coding-turn capsule, a ghost-edit flag) and collapsed six always-on chat render flags. Their `JENNY_ENABLE_*` names are accepted and ignored until 1.11.0.

**Fixes**

- Opening a Word document no longer fails under the code editor's script loader.
- A new chat made in a project while another chat streams stays in that project.
- An approval after building a Plan Mode plan no longer ends the turn as plan drift.
- Switching back to a streaming chat keeps its live thinking.
- A tool-call limit above 256 per turn no longer fails the first tool call.
- Command exit labels read pipelines with quoted arguments correctly, and a search that could not open its input is no longer reported as "no matches".
- Team: the ten critical and 24 high findings of an adversarial review are fixed, with its medium bugs. Team models are their own source ("From your teams" in Settings > Models, never a default or a model role); the rules pause holds end to end; a member keeps sharing an idle local engine while chatting on a cloud or team model; a shared model's context follows the serving node instead of a fixed 32K; project channels behave like other channels; on macOS and Linux, desktop hosting shows a plain notice instead of the Deploy form; Settings > Team keyboard, focus and copy fixes.
- Notes between a turn's steps stay in place in the Thinking view.
- Background jobs say why they ended. Session no longer reports a source that never answers; choosing Terminal starts Terminal 1; Clear in the run list can be undone. The MCP servers page no longer logs a render error on every launch.

### Migration and qualification

- Shell configuration moves from 59 to 60: the new sparse `workspace.tabPanes` map records which chat tabs belong to the second pane, and older layouts are upgraded on first start. Canonical sessions stay at schema 29 and the memory store at 10. The sidecar `API_VERSION` stays `2026-10-15`; Electron and its sidecar still ship together.
- New default-on flags with kill switches: `HELPER_WORKTREES`, `TOOLS_COMPUTER_USE`, `LIVE_RUN_VIEW`, `TOOLS_RUN_VIEW` and `STRATA` (each as `JENNY_ENABLE_<KEY>=0`). The `computer` tool stays off in each chat until its Computer switch is on. Retired: `JENNY_ENABLE_CHAT_WORKBENCH` (the old Chat shell is gone) and the ten flags named above; setting any of them is harmless until 1.11.0.
- A translation pass brought all 18 shipped languages level with English for the new strings, with no native-speaker review.
- The candidate passed the full local CI gate on the cut tree: 47 policy checks, 3,499 Node test files, 18,274 Python tests, 283 backend contracts, lint, typing, 92.5% sidecar coverage and the packaged-flow smoke. Before the cut, a first full gate found one error code without a failure class and two lines over the Python line limit, and the public-export probe found six personal paths in computer-use test fixtures. All are fixed. The real-app GUI suite and the packaged smoke in a Linux container were not run for this cut.
- Not yet covered by a person: computer use's long run and its interface steps, the Live tab with a real program and the folded right rail at 700 px; a Strata A/B against NInfer (stopped partway); the Team fixes' two-member real-app run; the Chat workbench, the right-hand panel and the chat turn at the review widths in light and dark; the Settings and Models owner-run checks; first run on a clean profile; the live cloud checks for compaction (an Anthropic chat past 250k) and helpers (a write-mode helper, a model describing a chart it drew). The 1.8.7 list of owed checks still stands.
- Windows remains unsigned. Linux packages and the Apple Silicon build remain experimental.

### 1.9.0 download checksums

Published 2026-11-25 from public `abeb92da` (private `984276ff8`, tag `v1.9.0`): Windows installer,
experimental Linux AppImage and deb, and an experimental Apple Silicon DMG and zip. All four
release jobs were green on the build-only run and the tagged run.

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | 108f6374d9c2bb835b2300b1fd0c8fd95fa53fd2f603d838fcaf96a71af2f6ee |
| dist/Jenny-Setup-x64.exe.blockmap | eee00237b752a782cb4f6a841b71102b703dde80f3adbb2b150ed954d5a4e409 |
| dist/Jenny-amd64.deb | cad50bb145ec9a76a19eff852471a2a1f417104f523807e739afe95cd5bef6f0 |
| dist/Jenny-arm64.dmg | a9276932f37fdc4e9f383028b5389288053091e0a43b36f29de1ba45f2adb697 |
| dist/Jenny-arm64.zip | 9b9216abb1268b5be932b386c009512a1eb43d7013b28d15a140ac5179c8c1e6 |
| dist/Jenny-x86_64.AppImage | 2b3f05fd8b9998085e51ad58ac15d2fc72a20c11043dc830b9b17c02f960283f |
| dist/SHA256SUMS-linux.txt | 8501649683f2982dfdf14f8bd73d4fead2d7151a0c9ee207858de1fe4bf451df |
| dist/SHA256SUMS-mac.txt | 9f996af6ed7ed9fba3cc7231c9a3e8fc4a974bbd2b439dfc9e3287229398d862 |
| dist/SHA256SUMS-windows.txt | d80e934a9d5bdefa809d2df8c2d456eeea50109d5adce4ae15368f2286237b0a |
| dist/latest-linux.yml | dd80e55dd6c233a06c17184a7088ccef9430a21bbe5aee36a638ac2ce27dcf04 |
| dist/latest-mac.yml | f94da19beee5d77362409bb63377f01eec368d8a445c7196fcb63e9f18a4aec3 |
| dist/latest.yml | a5c78f3211bd6037dc9621e22f16e127c6765b0cc15899af3a36d93030b51966 |

## 1.8.7 - 2026-11-18

Everything landed since 1.8.6, through private `main` on 2026-11-18: a short
patch release. The headline is Word documents in the Workspace: a DOCX tab now
opens in a Read view that shows the document as authored, with a print-accurate
Pages view beside the editor. It also fixes frictions seen in a long agent
session: the artifact and subagent panels, the Python tool's approvals and its
long output, and Word and PDF reads.

### Changelog

**Features**

- DOCX Read and Pages views: a Word document in the Workspace opens in Read, which shows styles, headers, footers, footnotes, tables and tracked changes as authored. Edit is the existing editor and stays the only way to save. Pages is a read-only, print-accurate view: Jenny converts the document to PDF with Microsoft Word or LibreOffice, whichever is installed, and shows it in the PDF viewer. Read keeps only pictures and styles from inside the document, and links in it never navigate. Kill switch for Pages `JENNY_ENABLE_DOCX_PAGE_VIEW=0`.
- Python "Always for this chat": the Python tool's approval card can allow it for the rest of one chat. The grant lives in memory only, is cleared when the chat is deleted or reset or Jenny restarts, and never applies on a server host, in Strict safety, during an idle pause, or in a turn of the Jenny chat that is not on Full auto.

**Fixes**

- The artifact panel keeps the open artifact while a message streams, unless that artifact itself changed; an unsaved edit is kept instead of being overwritten from disk.
- A subagent's report is trimmed to fit, transcripts first, so the subagent monitor shows every answer; a finished subagent panel stays open when the live entries leave the messages.
- One approval for a round of edits now carries a batch's later Python calls too.
- Long Python output is saved to a file in the project's `.jenny` folder instead of filling the chat, and scratch paths are shown masked.
- Reading a Word file can take a range of paragraphs, a PDF page past the end is clamped with a note, and a path starting with `~` gets a clearer message.

### Migration and qualification

- Canonical sessions stay at schema 29, the memory store at 10 and shell configuration at 59. The sidecar `API_VERSION` stays `2026-10-15`; Electron and its sidecar still ship together.
- New default-on flag with a kill switch: `DOCX_PAGE_VIEW`, as `JENNY_ENABLE_DOCX_PAGE_VIEW=0`. The DOCX Read view uses docx-preview 0.4.1 (Apache-2.0) with JSZip 3.10.1.
- A translation pass brought all 18 shipped languages level with English for the new strings, with no native-speaker review.
- The full local CI gate on the cut tree passed 8 of its 9 stages: 47 policy checks, 3,428 Node test files, 17,911 Python tests, 284 backend contracts, typing, 92.4% sidecar coverage and the packaged-flow smoke. The ninth, lint, found one needless escape in a test string; it is fixed, and ESLint over the whole repository and that test file pass. Before the cut, a review of the new DOCX views found the Read view could not load its library in the app (it worked only in tests), and the startup script budget was over by 6 KB; both are fixed, the budget by a re-base the owner approved. The real-app GUI suite and the packaged smoke in a Linux container were not run for this cut.
- Not yet covered by a person: the DOCX Read and Pages views in the real app, with a real Word and a real LibreOffice conversion; Python "Always for this chat" in a live chat; the artifact and subagent panel fixes in a long live session. The 1.8.6 list of owed checks still stands.
- Windows remains unsigned. Linux packages and the Apple Silicon build remain experimental.

### 1.8.7 download checksums

Published 2026-11-18 from public `402b9c84` (private `1ba700bcd`, cut `e05333be2`, tag `v1.8.7`): Windows installer,
experimental Linux AppImage and deb, and an experimental Apple Silicon DMG and zip. All four
release jobs were green on the build-only run and the tagged run.

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | 1e2444ff80afd48302fca2a83c8e7240937cfa58cb4a95495523a74650ff1834 |
| dist/Jenny-Setup-x64.exe.blockmap | 6b8318d7d5162763605ae2cb286eeb67a5ac20851dc8bba3375aebf8d9357960 |
| dist/Jenny-amd64.deb | e594a395bcebf0fd93835beaf95dfc4525c693d0b597a9ec1b2478ba00f99742 |
| dist/Jenny-arm64.dmg | eb76e655a219060fb824426145bc2ad05284505fadc5bc1113b62c69c848da80 |
| dist/Jenny-arm64.zip | a11ce3142dd4b797a01478e9eecd0f31bc1bd28d89ded324706e37bb32f8f3df |
| dist/Jenny-x86_64.AppImage | 973ee9fe218620673d613befca7dd090dd95a1a7883c9cd3ae2b06548fbfe06e |
| dist/SHA256SUMS-linux.txt | 8e5967d8058bc3641b9884e906c8ad8f833b4b98652e2d9c58c0493311682966 |
| dist/SHA256SUMS-mac.txt | 0ec075be850f8b3c62bd8372dba1888084a6a37e016477451c8606e7e85c6c06 |
| dist/SHA256SUMS-windows.txt | fc3bf12dc8c98ee2edbbed6efe5a0b6797e746fc508779e9f62623751e0f8542 |
| dist/latest-linux.yml | df7d4bf3c7fde14d67383a350350c977535ed3dda9bbda52d1dbb8fb56f027f9 |
| dist/latest-mac.yml | ed77a1bc2a02a2098869bce75bf9b84f768e786ee764618080b569dc5cadce54 |
| dist/latest.yml | b968ba2b6daedb773898cb4e085daf33bfb897cf3b5d26fa6d58def5389dbe98 |

## 1.8.6 - 2026-11-17

Everything landed since 1.8.0, through private `main` on 2026-11-17: 79
commits over two days.
The headline is Team chats that work like the local chat: a project
conversation now reads like a channel, with Jenny's work one click away,
approvals that show the exact change, plan mode, find, export, a file explorer
and a message menu, and a team host on Windows can now turn project files on.
The local chat gains a Terminal side panel, messages you send while Jenny works
are taken at her next step, and the session rail lists the servers a chat
started. Boards lay cards out along their arrows, and all 18 languages are level
with English again.

### Changelog

**Features**

- Team project conversations read like the `#team` channel: members' messages are channel rows and Jenny has one row per turn with a chip saying what she is doing (thinking, the tool and its file, writing, waiting for an answer) and how the turn ended, with Stop while it runs and Send again after a failure. The chip opens her full transcript in a panel on the right. Whoever may send can queue up to three messages while a turn runs. A question Jenny asks can be answered or skipped by any member with write access, and it goes for everyone once somebody does.
- Team chats as solid as the local chat: an approval card shows the exact change and refuses if it cannot, with Allow all for a round of edits; a failed turn says why; edits show their diff; plan mode shows the plan with Keep planning, Looks good, not yet, and Build it; find searches Jenny's work too; a conversation can be exported; a message menu offers copy, copy as Markdown, copy link, branch, regenerate, and edit and resend for the author; Ask a teammate and Hand to pass a question or the driver's seat to another member; approval receipts stay under their turn after a reopen. Drafts are kept on this PC, the Team box takes dictation, and the conversation you had open comes back after a restart.
- Team project files from the conversation: a file explorer with picture preview, path chips in answers and tool rows that open it, a Files button and an @file picker.
- Team conversations outside the Team tab: desktop notifications for project activity, Team rows in Needs you and the away digest on Home, Post to Team on a local answer, a project's boards listed on its page and Open in Team from the Board, and Team keys in the shortcuts overlay.
- Model-written titles for team conversations: a team host names a conversation after its first answer, never over a manual rename. Kill switch `JENNY_ENABLE_TEAM_TITLES=0`.
- Per-conversation model, thinking and tools in Team: a Tools chip and a model and thinking pill that only the driver can change and that lock while a turn runs; an offline model shows a red dot and offers the team default, and the host refuses a missing model by name instead of swapping one in. The channel shows a quiet line when they change.
- Team channels: members create channels from a + beside Channels, and a channel's menu renames it, sets a topic, archives or deletes it, greyed with the reason when not allowed. The creator or the owner manages a channel; only the owner unarchives or deletes; `#team` stays.
- Team project files on the host: the host's owner turns Project files on in Settings > Team (off by default), and the model then gets typed read, search, write and edit inside each project's folder, nothing else. Windows hosts may now turn it on. The page says whether members really get the tools and why not. While it is on, project "Always allowed" rules are paused, and a turn that may read project files only runs on a member's PC whose owner can already read that conversation. An edit leaves no copy of project text outside the project folder.
- Jenny knows when she is in a team conversation: who can read it, what a team server offers and what she cannot see, and she can look up the Team guide pages on the host.
- Team server page: a stopped, starting or failed server this PC hosts gets a page of its own with its state, people, projects, when it last ran and Start. A Start with Jenny setting (off by default) starts it at launch, never under Force local. Members can change their display name and their PC's name after joining.
- Team chat file previews: a text or code attachment opens read-only beside the channel, with Rendered and Source for Markdown, Copy text and Download; a small file shows its first three lines under its name; GIFs play inline. Team message text can now be selected.
- Chat terminal panel: the chat's side panel gains a Terminal mode showing the same terminals as the Workspace, with tabs, new shell, rename, clear, kill, Show in Workspace and Maximize. It opens from the More menu or Ctrl+backquote. Add to message puts a selection into the message box, never sends it. A project chat may run `terminal_run` in its own project while the Workspace has that project open, with a card every time and no Always allow, and a finished run offers Open in terminal. A project chat never sees another project's terminal. Kill switch `JENNY_ENABLE_CHAT_TERMINAL_PANEL=0`.
- Agent steering: a message you send while Jenny works is taken at her next step and shown in place with a "Sent while Jenny was working" caption; text and pictures both work, and it ends a wait on a background command early. Anything she does not take becomes the next turn, as before. Kill switch `JENNY_ENABLE_MID_TURN_STEER=0`.
- Servers in the session rail: a Servers section after Background tasks lists the browser tool's page and background commands serving on a local port, each with Stop or Close. The Background tasks panel gains a Servers filter, the address and port, Open in browser and Copy address. Only local addresses are ever checked.
- Delegation from a cloud model: when the main chat runs on an API provider, a subagent task can use another model enabled on that provider, and a stale paid default fails the task instead of quietly running on the main model. Groundwork for handing a task to a local helper model is in place but has no Settings yet. Kill switch `JENNY_ENABLE_LOCAL_SUBAGENT_ENGINE=0`.
- Commands from the Jenny chat: `terminal_run` starts in its own terminal in a start folder, set in Settings > Editor > Terminal (Downloads by default), and refuses if the folder no longer matches the card you approved.
- Settings > About has a "Built with" list naming each third-party project Jenny uses, what it does and its licence, and the installers now ship the NOTICE and LICENSE files.

**Reworks**

- Boards follow their arrows: new cards an arrow touches sit after the card that points at them, the most connected group becomes the spine with the others beside it, and Tidy on a whole board does the same, then packs the rest underneath. Connectors are straight runs with rounded corners that avoid other cards, with a larger head and labels on pills. The card under the pointer or the selected card keeps its connectors and the cards they reach lit while the rest step back, with a short light along the lines (off under reduced motion). A note still at its first size grows to fit its text, and a proposed note is previewed with its text.
- The Team tab is always in the header while Team is on. With no team it shows a start page with Host a team and Join a team, and still opens no team connection until you do. A connected team opens on an Overview: who needs the owner, the server and sharing facts with Stop, Invite and the GPU switch, people and recent activity. Settings > Team gains a summary line, folds the rarely used groups, and has a "This server" group.
- Team conversations can be renamed and deleted from the list's row menu without opening them; delete is for project admins and is refused while a turn runs. "Show earlier messages" reads older pages, and a running conversation shows a dot.
- Approval receipts in Team read "You allowed this at 09:28, in Lena's turn", and the Team box's placeholder quotes the conversation title.
- Switching views is quicker: the Board stays built and quiet while you are elsewhere instead of being rebuilt, and opening Chat takes under 30 ms instead of 60 to 90 ms.
- Tool results tell the model when you approved its card, and a refused app action reads as refused, with a reason, instead of as done; a command that timed out is reported as unconfirmed so it is not run twice. Tool rows in history carry the date they ran.
- Requests to Claude through an API key cache the base prompt and the leading system text separately.
- Sketch drawings no longer carry the drawing library's watermark; it is credited in Settings > About instead.

**Fixes**

- Team host file tools: in 1.8.0 no team host registered the file tools on any platform, Linux and macOS included; they now work once the owner turns them on.
- With "Load model at startup" off, a launch now reads ready instead of showing "Model failed" and a "Model failed to load" toast, and a Default send loads the configured default model. Diagnostics no longer reports "Jenny can't reach your model server" for a local server that is simply stopped, or for a missing Ollama the chat engine does not need.
- Team: saved teams now load on a launch with no model loaded, so the team row, names and Start work; this PC connects to its own team server as soon as it is running instead of after a backoff of up to a minute; a renamed team shows its new name at once; a new project's channel reaches its members at once; and paging through lists no longer trips "Too many changes in a minute".
- Team turns: models a member shares now carry their thinking and vision support, so team conversations offer Thinking; a High turn on an Ollama node no longer fails; a turn no longer fails at a thinking checkpoint; and a project conversation says when nobody shares a GPU, with a button to the share switch.
- Team messages: file paths no longer show as links that did nothing.
- Boards: a double-click edits the note under the pointer instead of adding a new one, a new board opens with its name ready to rename, and Ask Jenny puts the caret in the message box when the chat column is already open.
- The composer lists a downloaded NInfer model while its server is stopped or another engine is active.

### Migration and qualification

- Canonical sessions stay at schema 29, the memory store at 10 and shell configuration at 59. The sidecar `API_VERSION` stays `2026-10-15`: agent steering adds two optional notifications and one acknowledgement behind a negotiated capability; Electron and its sidecar still ship together. On a team host, the team audit log moves to schema 5, the project audit log to 4 and channel files to 3; older files are upgraded when they are read.
- New default-on flags with kill switches: `CHAT_TERMINAL_PANEL`, `MID_TURN_STEER`, `TEAM_TITLES` and `LOCAL_SUBAGENT_ENGINE`, each as `JENNY_ENABLE_<name>=0`. A team host's Project files switch and Start with Jenny are both off until the owner turns them on.
- A translation pass brought all 18 shipped languages level with English, with no native-speaker review. The prompt for deleting a team conversation now has its own string, apart from the project delete prompt, so every language shows it again.
- The candidate passed the full local CI gate on the cut tree: 47 policy checks, 3,425 Node test files, 17,861 Python tests, 284 backend contracts, lint, typing, 92.4% sidecar coverage and the packaged-flow smoke. Before the cut, the full gate found one team connection test that read its baseline before setup finished under load, and the public-export probe found six shipped comments citing unshipped documents and four personal paths in one test. All are fixed. The real-app GUI suite and the packaged smoke in a Linux container were not run for this cut.
- Not yet covered by a person: team host file tools on Windows across two machines, and on OneDrive, ReFS or Dev Drive folders, an elevated launch and a signed build; the two-member runs of Team chat parity (the transcript panel while a turn streams, a notification that reopens a conversation, the file explorer and a picture, find over Jenny's work, plan mode's three choices, Regenerate, Edit and resend, Branch, Ask a teammate, Hand to, receipts after a reopen, dictation); the new Team screens (file previews, Overview and start page, conversation as a channel, model and tools controls, channels) with two members at three widths, light and dark, and in the Board's conversation column; Start with Jenny across a restart and a name change seen from a second PC; boards laid out along their arrows in the real app and with a real model; the chat terminal panel's Show in Workspace, a wrong-project chat and Add to message, and switching terminal tabs in the panel, where agent runs found the second terminal still shows the first; the look of agent steering's caption and of Servers in the session rail; an app-side refusal seen by the model in the Jenny chat; and delegation from a cloud model on a paid key. Agent runs on a local model have exercised agent steering, Servers, the chat terminal panel and the Jenny chat start folder.
- Windows remains unsigned. Linux packages and the Apple Silicon build remain experimental.

### 1.8.6 download checksums

Published 2026-11-18 from public `3120cad9` (private `d28033bf9`, tag `v1.8.6`): Windows installer,
experimental Linux AppImage and deb, and an experimental Apple Silicon DMG and zip. All four
release jobs were green on the build-only run and the tagged run.

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | 0be9f84acf3e5788d5f1ef2bcc1916332a25b3c784814d485e16594c1560b9ee |
| dist/Jenny-Setup-x64.exe.blockmap | f55ecedba13759427e3f3d4e26b408931412c0f28e8e21c4c0611f14ca964d77 |
| dist/Jenny-amd64.deb | 5dbca6ef15de62beb0afc3500f4e512be47c70ec55a6523780674d6269828017 |
| dist/Jenny-arm64.dmg | 57a07c312820e05c3c3096c89a073262a0c274a52da3b2aa3c0518ad3c12bf0a |
| dist/Jenny-arm64.zip | 13d9311f5a97be55cc6c64517f62cf058b3701d5b88fbfa047cdd07e8e7346ab |
| dist/Jenny-x86_64.AppImage | 4d49068d473f281d9508205389dc136b1ee0c3d9b946c527ac957387025ffb1b |
| dist/SHA256SUMS-linux.txt | b9b4b8ee6bed5b4a85b7cd8e0fda178bfc970acb9a5b98454bd589b9a0af6f33 |
| dist/SHA256SUMS-mac.txt | af79eb25909bb13c7efb4e62195cb8fdbfea184bb8644330e9a3880ae478f6db |
| dist/SHA256SUMS-windows.txt | 3253544c9e998b3d52571be1bde7fa1b6a2af29564a8cf8b9775214791946eb0 |
| dist/latest-linux.yml | 81fb13a7665ae595232b4e3b226c9ef0e19d450a8c1754a976aca038a70e3483 |
| dist/latest-mac.yml | 7726bc967b786ef5359865a4445c04fa60e075b19724196abf1ba7bc354ae0b4 |
| dist/latest.yml | c0576e6c74ff96770e256eafdc57504195e6fc4e896ed8339c6b24b6c79ef71c |

## 1.8.0 - 2026-11-15

Everything landed since 1.7.0, through private `main` on 2026-11-15: 713
commits over five days.
The headline is Team: one Jenny hosts and up to eight people join from their
own Jenny by invite, with a team channel, direct messages, shared projects,
shared boards, pooled GPUs and model files passed between members. It ships
switched on. Project boards and hand-drawn sketch blocks are on by default,
requests to Claude through an API key now match what the API expects, and
many chat screens are quieter and clearer. All 18 languages are level with English again.

### Changelog

**Features**

- Team hosting: Settings > Team can deploy a team on this PC or join one from an invite. The host holds the team; up to eight people, the owner included, join from their own Jenny. Invites are single use, each device has its own key that the owner compares before letting someone in, members have roles, and a removed member is cut off at once and can rejoin with a new invite. The owner can hand the team over, recover it after a lost device, and export or restore a hosted team as one file locked with a password they choose. A Team tab joins the header once this Jenny has joined or deployed a team. Nothing of Team loads, and no team connection opens, until you host or join. Kill switch `JENNY_ENABLE_TEAM=0`.
- Team chat: a `#team` channel every member reads, threads with their own read marks, mentions, reactions, pins, edit history, "Seen by", search, typing and presence, file and image attachments, desktop notifications, team rows in Ctrl+K, and export of a conversation to Markdown or JSON. Direct messages go to one person or several. The host can read team data and direct messages, and the screen says so.
- Shared team projects: a project's conversations and channel are visible only to its members. The model gets typed read, search, write and edit inside the project's folder on the host, and nothing else: no commands, terminals, Git or Python. Any member with write access who is viewing the conversation can answer an approval, one answer wins, and who asked and who approved go into the project's audit log; a project admin can set "Always allowed" rules for typed edits. Members upload a folder into a project and download its files (2 GiB and 10,000 files a project). A deleted project's folder sits in a trash for seven days. A shared conversation's header says the host and the member whose PC answers can read it.
- Team GPUs and model sharing: a member can share this PC's GPU with one team from Settings, after a notice; the PC then runs whole turns for the team on its own local engine and holds no history. A member's own Jenny can pick a team model as an engine for private chats; the host keeps only who, when and how much, never the prompt or reply. The Team tab lists the team's GPUs, and the owner picks the team's model and sees seven days of use. A member can also send a model file to another member through the host, which keeps none of it. Force local turns all team networking off on that PC. Model sharing has its own kill switch, `JENNY_ENABLE_TEAM_MODEL_SHARING=0`.
- Team connections: members on the same network connect directly. Internet joining is a setting on the host: it asks the home router to open one port, says whether the host can be reached, and gives a reconnect code; an owner may add a relay of their own (never a public one), which only ever carries encrypted traffic. A headless Linux host image for Docker is included for owners who want a team host with no desktop.
- Project boards: a Board tab in the header gives each project boards where notes, files, images, links, chats and diagrams are placed, connected and grouped, with the chat docked beside the board and an outline view for keyboard and screen-reader use. Jenny never changes a board herself: from the docked chat she proposes changes, shown as ghosts and a Changes list, and you accept each addition, edit or removal. A board's contents reach the model only on turns sent from the docked chat. A flow Jenny proposes arrives as one note per step in a row, with remarks under their step, and Break apart lays a drawn flow out the same way. On by default; kill switch `JENNY_ENABLE_PROJECT_BOARDS=0`.
- Team boards: a team project's boards are shared with its members and changes arrive live. A member with write access who is viewing the board accepts Jenny's proposals, and who asked and who accepted are recorded; read-only members can view and export. History shows a board's last 200 changes, and a project admin can take a change back or restore a deleted board. The host can read team boards, and the screen says so.
- Sketch blocks: a model can answer with a fenced `sketch` block that Jenny draws as a hand-drawn, laid-out diagram (boxes, arrows, groups, step-by-step walkthroughs, ready-made shapes, molecules, maps), with hover, steps, export, and marking up a drawing to ask about it. Mistakes a small model makes are fixed or dropped, a chip lists what went wrong and puts a redraw request in the message box on click, and a drawing that is mostly wrong shows its source instead. Settings > Chat > Drawing instructions picks what the model is taught. Kill switch `JENNY_ENABLE_SKETCH_BLOCKS=0`.
- Claude through an API key: requests now match what the Anthropic API expects. Tool schemas it refused are accepted, a compressed reply is no longer read as empty, failed tool results are marked as failures, thinking survives an approval pause, and the reply cap leaves room for thinking. Claude 4.6 and later models get the effort picker, with "Minimal" as the lowest choice, and the picker shows the model's own name. The first message of a new chat started beside a board while another chat is answering now sees the board.
- One approval for a round of edits: when a model sends several file edits at once, the first card lists them all and offers "Allow all". Each edit still has to match exactly what the card showed. Commands keep one card each, and this never applies on a team or hosted server or in Strict safety.
- Finish this first: chats on one model take turns by default; a chat's menu, or the wait line of a chat that is waiting, can put that chat's task first until it ends, and the sidebar marks it "First". The Jenny chat can do the same with a tool. A reply waiting for the model no longer uses up its time limits.
- Open with Jenny: Jenny is listed in the system "Open with" menu for text, Markdown and code files on Windows, macOS and Linux, and never made the default. The file opens as an editable Workspace tab with no project created, and saves in place.
- Background tasks panel: background commands and linked chats get their own page in the chat's side panel, with live output while a command runs, Stop, Clear, Copy command, Copy output and Open full output. The chat's More menu toggles each side panel. Kill switch for the live output `JENNY_ENABLE_BACKGROUND_LIVE_OUTPUT=0`.
- Local engines: "Get drafter" and "Get vision" in the Tune drawer download a model's matching drafter or vision file from a pinned, checked list into the model's folder (kill switch `JENNY_ENABLE_GGUF_COMPANIONS=0`). A model the bundled llama-server cannot read now launches on the newest trusted build on disk that can, says so in one line, and offers "Get llama.cpp build N" when none can; a build you pick by hand always wins (kill switch `JENNY_ENABLE_AUTO_RUNTIME_PICK=0`).
- Scheduled checks never run on a model that is too small: a "Scheduled checks run on" setting picks the model, a check whose model is under 7B or missing is held with Run anyway and Skip, and the Jenny chat can keep its own model pinned. Kill switch `JENNY_ENABLE_SCHEDULED_CHECK_MODEL_FLOOR=0`.
- The Aurora theme: a dark palette with a still, painted night landscape behind the app.

**Reworks**

- Settings is one column on every page, with a regrouped rail (Readiness, Jenny, App, Work, System) and new General, Chat, Permissions and About pages; old links and search terms still find their rows. Settings > Models is rebuilt as Running now with a GPU memory map, one Library search, one table of engines and providers, and Local use. The header reads Home, Chat, Workspace, Board and, once you have a team, Team; Diagnostics becomes an icon by the gear.
- Sources in answers: a web claim carries a small number tied to its source, one numbered list sits under the answer with the rest behind "Also searched N more", a hover card shows the page with Open and Copy link, and copying an answer leaves the markers out.
- Messages and the composer: edit a sent message in place, with Resend enabled once the text changes; the hover row under a message is quieter; attachments sit inside the composer as thumbnails with placeholders while they prepare; a new chat says which project it is in and where its folder is; one quiet line above the composer offers to choose a folder; a failed save shows one line that stays until it saves.
- Question cards: Enter, Skip and number keys behave, Submit waits for an answer, receipts show in full after a reload, and you can answer in your own words from the message box while questions wait.
- Find in chat moves into each pane's session bar and marks every match on every palette. The keyboard shortcuts overlay covers app-wide shortcuts and has search, and Quick settings gains palette swatches, a Wide transcript switch and the model's name.
- Needs you works from the collapsed Chats strip: a mark under New chat opens the waiting items beside the strip, to answer in place, and waiting chats lead the strip.
- Image viewer: a filmstrip, no blank frame between pictures, panning that keeps the picture on screen, where each image came from with Details for every image, and Show in chat.
- Chat blocks: a calendar answer whose range is over says so instead of "nothing scheduled" and shows real day counts; a tool's diff shows the diff alone with changed words marked, how many lines a gap skips and "Open diff in editor"; code inside Thinking is a plain block with Copy on hover; Jenny's sprite sits on the rail beside the live row instead of a dot on every row.
- Toasts: an Undo toast closes on one clock with a draining line that pauses on hover, a chat delete has one Undo, an action closes its toast, and errors have a Clear all.
- Before and after pictures move out of the chat and stay in Changes; a page that moves or waits on the internet no longer gets pictures that say nothing.
- Model loading: before a model loads, Jenny checks free GPU memory and refuses a load that other programs would push into system RAM, naming them (kill switch `JENNY_ENABLE_VRAM_LOAD_CHECK=0`); startup and Default chats never start a model download on their own (kill switch `JENNY_ENABLE_NO_SILENT_MODEL_PULL=0`); llama-server keeps every layer on the GPU when they fit, about twice as fast on the owner's test model; a new chat starts on Default instead of the open chat's model.
- Longer local turns: a local model may now work a turn for up to two hours by default, with 300 task rounds and 200 tool calls; a stored auto-approval cap is kept.
- Startup: cloud engines no longer wait for Ollama, duplicate reads at boot are gone, and a failure before any engine starts shows an error box instead of closing silently.
- Diagnostics Activity says plainly when there is nothing to show and offers Clear search and filters; the chat side panel's file preview colours HTML scripts and styles, wraps lines under their indent and shows lines and size.

**Fixes**

- Chat timeline: a late end from an older stream no longer resets the newer turn, a failed send returns its bubble, scrolling up during a long think no longer jitters in place, late diagrams still pin a freshly opened chat to its latest message, and "Jump to first unread" shows a tall reply from its start. Long chats with many thinking checkpoints update in about 30 ms instead of up to 166 ms.
- Web: a second search in one turn no longer reuses source numbers, numbered sources now appear in the real app, and `fetch_url` no longer fails certificate checks on Windows for sites whose root Windows has not fetched yet.
- Translations: text shown by the app's main process was always English because its loader rejected the shipped catalogs; it now loads them.
- Tools: long lines in `read_file` are clipped with their true length, `grep_search` limits its context lines, `preview_test` reports page errors first, a wait on a busy tool says who holds it, and a Settings > Tools switch stays usable while it saves.
- Small local models with images: image parts are sent before the text, earlier attachments are named in history, image turns skip codebase search, and a file rename held by another program is retried.
- Workspace: the Preview button shows the file you are on, a preview Jenny presents from an idle chat opens it, and the explorer filter keeps its input on a narrow pane.
- Interface: the drawer shade no longer splits the title bar, the API provider drawer no longer scrolls sideways, sketches have no white corners on dark palettes, Show in chat appears for images in a single-pane chat, the find field keeps room in a narrow bar, the Jenny chat says it cannot see project boards, its "Finish this first" row names the chat, cancelling a new board note removes it, and the skills folder is no longer polled while the window is hidden.

### Migration and qualification

- Canonical sessions move from schema 27 to 29: 28 adds an optional list of the team GPUs a team conversation may run on, and 29 records on a user message which board it was sent from. Desktop chats are kept as they are; as with every schema move, an older Jenny opens a profile a newer one has written read-only. The change-picture store moves to record version 2. The memory store stays at 10 and shell configuration at 59. The sidecar `API_VERSION` stays `2026-10-15` (one additive optional `chat.send` field that bounds a request to the serving model's context size); Electron and its sidecar still ship together.
- Team is switched on in this release (it was off in 1.7.0), and project boards and sketch blocks are on by default. New default-on flags with kill switches: `TEAM`, `TEAM_MODEL_SHARING`, `PROJECT_BOARDS`, `SKETCH_BLOCKS`, `SCHEDULED_CHECK_MODEL_FLOOR`, `AUTO_RUNTIME_PICK`, `VRAM_LOAD_CHECK`, `NO_SILENT_MODEL_PULL`, `BACKGROUND_LIVE_OUTPUT` and `GGUF_COMPANIONS`, each as `JENNY_ENABLE_<name>=0`. The `jenny-team-bridge` binary that shipped unused in 1.7.0 is now used once you host or join. The Windows build adds a file access library for Windows team hosts; until its security review, a Windows host offers no model file tools in team projects (upload and download still work), and a Linux or macOS host does.
- A translation pass brought all 18 shipped languages level with English. Two board sentences read awkwardly in some languages (one English word in a proposal's remove line, and verb agreement when the actor is "You").
- The release workflow can sign Windows builds through Azure Artifact Signing; this release is not signed.
- The candidate passed the full local CI gate on the cut tree: 47 policy checks, 3,371 Node test files, 17,655 Python tests, 282 backend contracts, lint, typing, 92.3% sidecar coverage and the packaged-flow smoke. Before the cut, the first full gate found a sidecar startup import over its budget, two tests left stale by the Team default and the folder hint, and five palette colours nothing used; the public-export probe found 19 shipped comments citing unshipped documents and 29 personal paths. All are fixed. The real-app GUI suite and the packaged smoke in a Linux container were not run for this cut.
- Not yet covered by a person: Team beyond the owner's runs on two PCs on one home network (joining, admitting, messages both ways, leaving and removal), including a run across two networks, internet joining with a real router and relay, a node serving a real turn, model sharing between two PCs, a removed PC rejoining, export, restore and delete of a hosted team, history after a restart, the packaged app as a host, the Docker host image, every Team screen by eye, and the two-member team board run; project boards, sketch blocks and the Aurora theme in each palette, and a real-model run of the new cards-first board instructions; the Claude API route on Sonnet, with one approval for a round of edits, the picker names and a board in a new chat; Finish this first with two live chats; Open with Jenny in an installed build on Windows, macOS and Linux; the Background tasks panel with a running command; a real Get drafter, Get vision and Get llama.cpp build download with cancel and resume; a held scheduled check; and by eye, at three widths and in light and dark palettes, Settings and the Models page, the header, the sprite on the rail, sources, message editing, find, question cards, Needs you from the strip, the image viewer, calendar and diff blocks, shortcuts and Quick settings, toasts, attachment chips, the new-chat screen, save feedback, the folder hint, Diagnostics Activity and the file preview. Also owed: the installed 1.7.0 to 1.8.0 upgrade on Windows (schema 27 to 29).
- Windows remains unsigned. Linux packages and the Apple Silicon build remain experimental.

### 1.8.0 download checksums

Published 2026-11-16 from public `7631488d` (private `170630643`, tag `v1.8.0`): Windows installer,
experimental Linux AppImage and deb, and an experimental Apple Silicon DMG and zip. All four
release jobs were green on the build-only run and the tagged run. The first build-only run failed
on every leg because the export left out the sketch bundle sources; the public commit before the
tag adds them.

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | fcf65743bba6cabe559e842fb7fbb00336658d4b12ec2689fa899971feedd017 |
| dist/Jenny-Setup-x64.exe.blockmap | a7c47c2303b9ca29062be77ecaf7ec400df7899e87f77e8ed72b81cd582a32f1 |
| dist/Jenny-amd64.deb | 134092322f1d3e959ead51d05be64c9e7f62c3c2868ad9d42bdc7a457b5331ad |
| dist/Jenny-arm64.dmg | 2c8cff2790b4a0dd4a5976cd6ef5cbd6bbc1e3155816aa3a076c3975293d1698 |
| dist/Jenny-arm64.zip | 89f9651a2a4a580f956a6bffe2bd78b0a8b69025124246b91cdac58bebdb199f |
| dist/Jenny-x86_64.AppImage | d267d4e3f015678e94bf5224a7b93d7ed94de958d5a362a7877c735f7d611d27 |
| dist/SHA256SUMS-linux.txt | a7b46c703cecb593a5b71f3ef4bb75c62cc0236f40bf29944ef252fc4c0fdd2d |
| dist/SHA256SUMS-mac.txt | 6869b934d6ac97f382a664ab83de6621a589a43b44e481375a3172bfb2bc67ef |
| dist/SHA256SUMS-windows.txt | 4bc08c5755c82f1deb9b9704dbbbf049db0940a2af02a09d810442481fe5bfdb |
| dist/latest-linux.yml | 12cf7048c4c30386e1da399ac51798f5bdfc6857449a0099f6d18830002af3e7 |
| dist/latest-mac.yml | 57e7b5db56513bb00fb8acb41eee8a93e5ad464592ab35f8ac85fdc653a4d6b0 |
| dist/latest.yml | 01e02cf6258d480d9d20d307ed76f45c31d331f9a5081dc7dc2ce2ff760860ca |

## 1.7.0 - 2026-11-10

Everything landed since 1.6.1, through private `main` on 2026-11-10: 226
commits over seven days.
The headline is a local model that can browse in a page you watch beside the
chat, with your hands on the controls, while Workspace shows each file arrive as
the model writes it and pictures a web page before and after a change. ComfyUI
joins as a second image engine, the tool list a local model sees is shorter and
plainer, and chat names, the session bar, palettes, startup and scrolling are
calmer.

### Changelog

**Features**

- Browser use: switch Browser on for a chat and a local model can open web pages in a visible panel beside the chat, read them and act on numbered element references; Stop, Take over and Hand back work at any time. Each chat gets a fresh in-memory profile with no saved sign-ins; new sites, localhost and risky actions ask first; at most two pages are live; Strict safety turns it off; saved history keeps a step summary only. A new chat copies your last Browser choice, and a fresh install starts with it off. Kill switch `JENNY_ENABLE_TOOLS_BROWSER_USE=0`.
- Browser controls by hand: back, forward, reload, an editable address bar, site info, right-click, find and zoom. Downloads happen only by hand through the Save dialog (the model never starts one), PDFs open in the panel, failed, crashed, closed and blocked pages say so plainly, handing back after a sign-in warns you once, and a fixed status line stops the page resizing on every step.
- Browser sound and ad blocking: a page keeps playing when you leave its chat only if it was audible when you left; a speaker icon on the chat's row and one mute control in the title bar cover the app; the model knows whether media is playing and where a video is. Ad blocking is on by default per chat with a switch in the panel, its filter lists ship with the app, and a site's own Skip button is pressed for you.
- Follow Jenny: when the model writes or edits a file, Workspace opens a read-only draft tab that fills as the model writes. It never touches the disk or your own tab and never takes the editor while you type; the chat's approval card stays the only place to answer. A "Follow Jenny" switch sits in the Workspace status bar. Kill switch `JENNY_ENABLE_FOLLOW_JENNY=0`.
- Before and after pictures: when a turn changes a web page in the workspace, or a stylesheet, script or image it uses, Jenny pictures its first screen before and after the turn. Changes shows the pair with a slider, the chat shows it small under the reply, and the Working tree page compares against the last commit; a phone-size check and a Settings switch are included. Kill switch `JENNY_ENABLE_CHANGE_PICTURES=0`.
- IDE live preview: the HTML preview builds linked stylesheets, scripts and images into the page, updates as you or the model edit with the scroll position kept, offers Reload and Try again, blocks links inside the sandboxed page with a note and recovers when a page script navigates away. Not loaded yet: fonts linked from CSS, module imports, CSS `@import`, root-relative paths and web URLs.
- ComfyUI image engine: Settings > Models > Image engine can use your existing ComfyUI folder. Jenny starts it headless on loopback, runs a shipped recipe (MiniMax-H3-Image first), puts the picture in the chat and stops ComfyUI so the chat model gets the GPU back. Jenny does not install ComfyUI, run custom nodes or take your own workflows. Kill switch `JENNY_ENABLE_IMAGE_COMFYUI=0`.
- Full auto for the Jenny chat: an armed state over Auto, behind a warning, that removes every remaining approval stop for the turns you send and for wake turns. Scheduled checks and digests keep asking, deny rules still refuse, and it ends at restart. Kill switch `JENNY_ENABLE_PRIMARY_FULL_AUTO=0`.
- Chat names from your local model: after the first reply, the local model names the chat in two to six words, once, and never over a name you gave it. Kill switch `JENNY_ENABLE_SESSION_MODEL_TITLES=0`.
- Chats sidebar multi-select: Ctrl/Cmd+click, Shift+click and Ctrl+A select chats without a Select mode; right-click a selection to move it to a project, archive or restore it, or delete it (confirm, then a 6-second Undo); Escape clears it. The Jenny chat is never selected.
- Move a model on Add: "Add GGUF model..." offers to move a file picked from Downloads or the Desktop, with its projector, drafter and shards, into its own folder under your model folder, with progress and Cancel across drives, and warns when the bundled llama-server does not know the file's architecture.
- Synced workspace sandbox: a third command-sandbox setting runs commands offline in a Linux copy of the workspace (Docker) and writes changed files back after a restore point, with the Changed files review and Undo. `.git`, `.jenny`, hook and dependency folders and links are never written back.
- Local engines: the managed llama-server stays on the GPU, drafts with a model's embedded MTP head and streams live speed numbers; Tune > Engine shows the served context; the Tune drawer is plain-language rows and accepts a custom context window. NInfer reuses its prompt cache across turns.
- The Chalk palette, Slate's light twin.

**Reworks**

- Session bar: one bar per chat pane replaces the floating buttons. The branch and its uncommitted counts are one control, Changes gains a Whole branch tab, Transcript view and Wide move into a menu, the wayfinder becomes one jump pill, the Session rail glides and resizes, and Ctrl+\ closes the panel. The Context button is gone.
- Jump control: a small circle over the composer that shows only after you scroll up, with Jenny's sprite while she works. Back to prompt moved to the chat's More menu, and the composer's last-prompt button is gone.
- Palettes: every palette now sets every colour, so Lexicon and Rocko no longer show Midnight's blue; a contrast check covers the sidebar, secondary text, the composer placeholder, button labels, the accent and the editor; every palette has editor colours. Signal is retired, and a saved Signal opens as Obsidian.
- Plan mode: each step opens with a short action phrase that carries the scan, Notes use the chat's Markdown styling, Notes and the check fold and stay folded, and a decided plan shows every step.
- Startup: the star curtain runs in a worker so script loading cannot stall it, the window opens in your palette's colours, and the curtain dissolves or collapses into the name depending on how much sky appeared. Reduced motion and animation off show no sky.
- Tools for local models: the session spawn, wait and result tools are no longer offered; `mermaid_generate` gives way to fenced mermaid blocks; 19 rarely used tools are found through `tool_search`; `automation_read` is merged into `automation_list`. Failures share one wording, near-miss arguments are repaired, results are smaller and descriptions plainer.
- Faster search: `grep_search` over a whole large repository takes under 2 s instead of about 6 s, and `knowledge_search` is about twice as fast, with the same output.
- Windows commands start through a small native launcher: about 30 ms instead of half a second per command in the installed app, with the old path as the fallback. Kill switch `JENNY_ENABLE_NATIVE_LAUNCHER=0`.
- Chats and turns: chat tabs open only when you ask; Deny on a card ends the turn; any chat can message the Jenny chat; the "Delivered" line clears at your next send or after 10 minutes; Enter on a bare slash skill runs it; `/handoff` asks for a destination project and whether the new chat continues or starts read-only; a path outside the project copies with a "Path copied" toast; stopping a background job from the rail reaches the model at its next step and never wakes a turn.
- Under the hood: two tech-debt waves split dozens of near-limit files into smaller modules with no change in behaviour.

**Fixes**

- Security: a command containing a bidi override or a zero-width character could run as read-only with no card and display reordered; it now always asks and shows the characters safely.
- Scrolling: a chat opens on its latest message in the first painted frame; the timeline no longer drops at each tool start, jumps while a tool-heavy reply streams in a long chat, or slides when an answer starts under a closing Thinking panel; following re-latches at the bottom, with a floating return-to-latest button.
- Chats and delegation: a final answer stays after its turn's tool rows when its message is missing; a running delegation keeps its card and children when the chat is reopened; chats started by another chat get its tool switches; a woken chat can close its browser page and a delegate frees its page when it reports; Jenny's launch permission works when her own chats report back; model-written names fired on the real send path only after a fix.
- Tool loop: a local model no longer repeats a refused tool call; a turn continues when the app refuses a tool before any card; an approved call that meets a busy resource waits without a second card; the tool-output sanitizer no longer redacts ordinary code; `diffs` reach Changes and Undo for Synced workspace runs; a stalled compaction summary is no longer re-asked as a malformed reply.
- Interface: Space in the chat rename box no longer commits the rename; the jump control reaches an unread reply; More > Back to prompt works in the first chat pane; a reply that edits several pages gets pictures for each; a late draft is followed and Workspace no longer opens blank after a chat wrote a file; `/handoff` keeps its project, link and Plan mode while another chat is busy; the Tools panel title no longer hides under the header on a short window; unsaved plan edits survive a re-render; PDF thumbnails are no longer blocked.
- Updates: an unpacked build falls back to the GitHub releases check.

### Migration and qualification

- Canonical sessions move from schema 26 to 27: a user message may carry an optional `author` field reserved for team hosting. Desktop Jenny never writes it and the upgrade adds nothing to existing chats; as with every schema move, an older Jenny opens a profile a newer one has written read-only. The image model store moves to v2 (ComfyUI sets) on first start. The memory store stays at 10 and shell configuration at 59. The sidecar `API_VERSION` stays `2026-10-15` (one additive method for chat names and one optional field); Electron and its sidecar still ship together.
- Team hosting is in the source but switched off in this release: Settings has no Team page, no team code loads and no team connection opens. Its bundled `jenny-team-bridge` binary ships unused.
- The release workflow can now sign Windows builds through Azure Artifact Signing; this release is not signed.
- The candidate passed the full local CI gate on the cut tree: 46 policy checks, 3,059 Node test files, 17,287 Python tests, 282 backend contracts, lint, typing, 92.3% sidecar coverage and the packaged-flow smoke. Before the cut, the public-export probe found four shipped comments citing unshipped documents and two personal paths in source; both are fixed. The real-app GUI suite and the packaged smoke in a Linux container were not run for this cut.
- Not yet covered by a person: browser use and its controls, sound and ad blocking on your own sites; Follow Jenny, before and after pictures and the IDE live preview in your own projects; a ComfyUI image on your machine; Full auto with a deny rule and a scheduled check; the session bar, jump control, palettes, Plan mode and startup by eye, maximized and in a packaged build; multi-select, moving a model across drives and the Synced workspace sandbox in the real app; the native launcher in the installed app; and the installed 1.6.1 to 1.7.0 upgrade on Windows. The fixes from the last real-app check of multi-select, the jump control and Follow Jenny were tested headless and not yet rechecked live.
- Windows remains unsigned. Linux packages and the Apple Silicon build remain experimental and were not retested on native hardware for 1.7.0.

### 1.7.0 download checksums

Published 2026-11-11 from public `9f6a8218` (private `ac71ced7b`, tag `v1.7.0`): Windows installer,
experimental Linux AppImage and deb, and an experimental Apple Silicon DMG and zip. All four
release jobs were green on the build-only run and the tagged run.

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | 7cb17fb8e3faf2a5ca8807d60c4c1809d398a9813360b208763454c2dfc8a5b6 |
| dist/Jenny-Setup-x64.exe.blockmap | d51ba5214603ba3dc5ae8025678761e575c9e0189c2c2d5ae6203ae1753aff8c |
| dist/Jenny-amd64.deb | 66fff4b4dc96bee53aa3e716c5196b4026b7e27d25adbdbb6a067b8e0f5adcb5 |
| dist/Jenny-arm64.dmg | 97361728d3e3e2e84e311b8331e22f0b3febb3bccda694b83664b3d3d6c71566 |
| dist/Jenny-arm64.zip | 0f8d550f12e3c6efeb3379191e0a4dfc4ad51a6100af305191daa2dd7c4755c7 |
| dist/Jenny-x86_64.AppImage | 76a2249414837d0ef3b3400c927a85f15ed212f4f659d8f647659f925aa8f59c |
| dist/SHA256SUMS-linux.txt | 4fdcc8c9e973fa705e1cea412272d6b0be22e24fb9e807b597948a93cafa9f57 |
| dist/SHA256SUMS-mac.txt | 37ea511707452f0f6de817769b4dc73be845963966133a84b2f786046f8bebf2 |
| dist/SHA256SUMS-windows.txt | 567115b28f5930962592340506956b878437a122cb377ee7c1cd0952c619a63c |
| dist/latest-linux.yml | 9802df16ee4c70740d2ae935b2e518d50e6becf4637921d9653c6dd801686849 |
| dist/latest-mac.yml | 2ec32c0e32650e20dc65104c91506a5c74f520ee3307b030f184b57f67df5cee |
| dist/latest.yml | 4c1032995cb37dd74e5500a21cb71804bcc79d24a5635a67064f1a0c48cdf63f |

## 1.6.1 - 2026-11-03

Everything landed since 1.6.0, through private `main` on 2026-11-03: 104
commits over seven days.
The headline is a Jenny chat that can run the app for you: it changes
settings, organizes and moves chats, creates projects, opens views, reads and
runs terminal commands and runs approved checks on a schedule, each behind a
card you decide and rules you set, while every chat gets read-only commands
without approval cards, background work it no longer sleeps through, live test
progress and a Wide transcript.

### Changelog

**Features**

- Jenny chat changes settings: asked to, the Jenny chat reads and changes a closed list of settings (palette, typography, text size, app zoom, chat width, transcript view, language, 24-hour time, default run mode, editor font size, tab size and auto save, memory and notification switches). Every change shows a card with the app's own before -> after rows, even in Auto; it applies all or nothing, never offers "Always allow", and "Needs you" never approves it. Activity lists each "Settings changed" entry with Undo. Kill switch `JENNY_ENABLE_PRIMARY_SETTINGS_WRITES=0`.
- Jenny chat manages chats: it renames, pins, unpins, archives and unarchives chats, and on an always-shown card moves a chat to another project or sets its model, effort or run mode (Ask, Plan or Propose, never Auto, never its own chat, never a busy one). Each change appears in Activity with Undo. Kill switch `JENNY_ENABLE_PRIMARY_CHAT_MANAGE=0`.
- Jenny chat projects and forks: it lists your projects with folder state, chat count and last activity, creates a project bound to a folder you named (always carded, one-off only; drive roots, home and credential folders, system folders, a path that resolves elsewhere and a folder already bound are refused before any card; Undo removes it while it is still empty), and can offer a new chat that starts as a fork of another. Kill switch `JENNY_ENABLE_PRIMARY_CHAT_PLACEMENT=0`.
- Jenny chat opens the app: it can open Settings at a section, a chat, a project file at a line, the terminal, Activity or a chat panel, close a pane, put two chats side by side and collapse the sidebar. It acts at once only while you are idle on the Jenny chat; otherwise a "Jenny wants to open ..." chip waits for your Open or Apply. Kill switch `JENNY_ENABLE_PRIMARY_APP_VIEW=0`.
- Jenny chat export and terminal: `session_export` saves a redacted Markdown copy of a chat to Downloads; `terminal_read` reads the newest lines of a Workspace IDE terminal (any terminal from the Jenny chat, a project chat only while the IDE has its project open, secrets redacted); `terminal_run` sends one command line to a terminal tab of its own, from the Jenny chat only. Export and terminal runs always show a card, even in Auto, and never offer Always allow. Kill switches `JENNY_ENABLE_PRIMARY_CHAT_EXPORT=0`, `JENNY_ENABLE_TERMINAL_TOOLS=0`.
- Scheduled checks: ask the Jenny chat to check something daily (on chosen weekdays) or every so often (30 minutes at the least), approve the card that reads back the cadence, next times and instruction, and the check runs as a visible Jenny-chat turn marked "Scheduled check · <title>" that asks before any tool. Checks are listed on Home under "Jenny checks" with Turn off, Turn on and Delete; a new or re-timed check never fires at once for a time already past; at most 12 run an hour and 48 a day, and Pause holds them. Kill switch `JENNY_ENABLE_PRIMARY_SCHEDULED_CHECKS=0`.
- Your rules for the Jenny chat: Activity > Permissions gathers launch permissions and your own rules into one "Your rules" list with a sentence-style add form: allow, ask or deny its messages, allow or deny starting chats, and deny stopping chats, scheduled-check changes or settings changes, per chat, project, chats Jenny started or everywhere. Deny wins over ask over allow; a woken, scheduled or digest turn never uses an allow rule; a blocked action reads "Blocked by your rule". A message card offers "Always allow for chats Jenny started". Kill switch `JENNY_ENABLE_PRIMARY_ACTION_RULES=0`.
- Jenny chat notifications: with Jenny in the background, a finished check toasts "Check done: <title>" and wake replies from the Jenny chat collapse into one "Jenny has N updates" toast. Settings > Notifications gains "Jenny finishes a check or an update" (on by default), and the Jenny chat's quiet hours silence its notifications.
- "While you were away" (default off): turn it on in Settings > App > Jenny chat > Digests and, after four hours away, Jenny posts one quiet read-only summary of what happened in your chats when you return, only with its model already loaded (it never starts one), at most once every six hours and never inside quiet hours (default 22:00-07:00). Activity shows Digest and Digest held back with the reason. `JENNY_ENABLE_PRIMARY_DIGESTS=0` forces it off.
- Read-only commands without asking: a `run_command` the classifier sees as read-only inside the project (allowlisted programs and git read verbs, no write or launch arguments, no redirects, every path in the project) runs without a card in Ask, Auto, Plan and Propose and in chats Jenny starts; Plan and Propose refuse any other command instead of asking. Your own ask and deny rules, paranoid mode, hosted mode, the Docker sandbox and Python keep their gates. Kill switch `JENNY_ENABLE_READ_ONLY_COMMANDS=0`.
- Background jobs: a background command that finishes while Jenny is still working is announced before her next step, so she keeps working instead of waiting; one that finishes after the turn wakes the chat once (not after Stop, while paused or past six wakes in ten minutes), and a sleep run while jobs are live ends as soon as they settle. Jobs live in the Session rail's Background tasks section with elapsed time, Stop, a "N finished" history and their output; the Session toggle reads "N running" when the rail is hidden. Kill switches `JENNY_ENABLE_BACKGROUND_JOB_NOTICES=0`, `JENNY_ENABLE_BACKGROUND_JOB_WAKE=0`.
- Live test-run progress: when Jenny runs pytest, `node --test` or the safe runner, the command row shows a bar, counts, time left, failures as they happen and a per-file grid, and keeps a summary when done; multi-stage runs follow the biggest running stage. A background run shows its percentage in the Session rail, and the taskbar mirrors the newest run (red on a failure). Kill switch `JENNY_ENABLE_TEST_PROGRESS=0`.
- Work leases: chats, other Jenny windows and Claude Code sessions that would collide (two test suites in one tree, two git writes in one repository, an install under a running suite) now take turns; the later chat parks until the work is done (holding no place in the model queue meanwhile), a chat never waits on its own work, and its waiting line names the holder ("Waiting for "<chat>" to finish its tests.", a Claude Code session or another git command) with Open that chat, while the holder's job shows "N waiting" in the rail. Kill switch `JENNY_ENABLE_WORK_LEASES=0`.
- Next-step card: at the end of a turn Jenny may show a Next step card under the reply with a short recap, one question and up to three reply buttons; a click sends that reply as your message, and the turn ends at the card. Kill switch `JENNY_ENABLE_TOOLS_NEXT_STEP=0`.
- Image prompts you write: `/image <prompt>` arms the composer with an "Image · drawn as written" chip, a size and an optional "Same seed", and the image is drawn from your exact text instead of the model's rewrite; generated figures gain Edit prompt, and a pinned prompt that was not drawn comes back to the composer.
- Wide transcript: Settings > Appearance > Chat width gains Wide, which lets the transcript, cards, code and composer span almost the whole window; a toggle beside the transcript view control and Ctrl+Alt+W switch it, and one-line thought, tool and receipt rows now fill the wider line.
- Calmer live reasoning: at 100 tok/s and more, the growing reasoning text fades in like an answer, lands without blur and the view glides instead of jumping; in the Thinking view a streaming reasoning body grows until it fills the chat and then scrolls inside itself, so the timeline holds still. Kill switch `JENNY_ENABLE_REASONING_LIVE_BOX=0`.
- Home Usage: a togglable Home section with 1d / 7d / 30d / 6mo / 1yr / All token totals, a year heatmap, favorite model, streak, Local share, busiest day, peak hour and speed. It keeps its own daily record, survives chat deletes and is seeded from the 30 retained days on first run. Kill switch `JENNY_ENABLE_HOME_USAGE_STATS=0`.
- Your data: Settings > Data & Privacy gains a "Your data" group with the total Jenny keeps on this PC and, per category, its size, location, Open folder and Clear with an itemized confirm (Delete all chats asks you to type the count). Deleting a chat also clears its background-job outputs and repository anchors, and the toast says what was freed. Kill switch `JENNY_ENABLE_DATA_USAGE_PAGE=0`.
- Clickable paths: absolute and `file:///` paths, folders, `list_dir`, `glob` and `grep` rows and plain prose paths open in the IDE (folders reveal in its tree); right-click or the hover ⋯ offers Reveal in File Explorer and Copy path, also in Changes and job rows. In the Jenny chat, a path inside any registered project opens a read-only preview. Kill switch `JENNY_ENABLE_ABSOLUTE_PATH_LINKS=0`.
- Chat side panel text: the file preview and Changes panels select and copy cleanly, gain Copy file contents, Copy diff and Copy path, an Ask Jenny chip and a right-click menu that put a `path:a-b` reference and the lines into the composer (never sent), find in file (Ctrl+F), Wrap for diffs, and Previous / Next file with [ and ] in Changes.
- Smaller additions: `/reset` and `/forget-chat` open the Jenny chat's Reset and Forget confirms and, with `/activity`, are listed only in the Jenny chat; the uninstall assistant offers "Also remove my skills", off by default.

**Reworks**

- Composer tools panel: one list where each tool family or MCP connection is a row with its icon, a one-line state (what it does, how many are ready, or why it is blocked and the fix), an expandable member list and a switch; search finds tool names and the head reads "N of M on". The chip cloud and All tools view are gone, and the bar chip reads Tools with an amber "N off" only when the chat differs from your defaults.
- Security hardening: Always allow on a command now saves its program and subcommand ("npm test" with any arguments) or the exact command when no safe prefix exists, and a chained, redirected or substituted command offers Allow once only; the first `verify` after a workspace write in a turn asks; `python_execute` without a workspace binds its own scratch folder; cross-origin redirects drop caller headers and refuse a kept body, the redirect limit is checked before the next hop resolves, the loopback opt-in opens only loopback, and cloud metadata addresses are always refused; Markdown links to a file host lose their link and Mermaid images keep only inline pictures; Workspace Git panel reads ignore repository filter, diff-driver and credential config; hosted commands run only on the record of your approval of that exact call.
- Tools: `grep_search` and `glob_files` skip what git ignores (an unscoped search of a large repository completes in about 13 s instead of stopping at the 30 s cap) and accept comma lists; `create_artifact` can replace or edit an existing artifact, and a revised HTML artifact is never auto-allowed; outside-root refusals name the project folder; Jenny is steered to one read-only `run_command` instead of a Python script for inspection.

**Fixes**

- The Jenny chat's `terminal_run` and its open and close terminal views reached helpers that were never wired and threw.
- Approvals and timeline: a chat reopened while a command or write approval waited showed a card that could only Deny; switching Ask to Auto mid-turn refused ask-class tools with no card; each approved batch no longer adds its own checkpoint; "Allowed once" no longer draws above its tool row after a reload; a turn parked and resumed on a new stream stays inside its turn card; the activity sprite no longer hides between tool actions; an open HTML artifact no longer sticks on "Loading artifact..." after a turn.
- Tools and router: a stale workspace manifest read no longer makes every later file tool in the turn fail; an empty reply after tools with open todos continues once; a skill named mid-message with `/<command>` applies to the turn.
- Setup: Capabilities Save failed its read-back on every save; a failed boot read no longer looks like a fresh install; deleting the current project reopens the workspace step instead of bringing back "Let's finish setting up Jenny" with the wrong subtitle; Ollama detection stays local and endpoint checks do not follow redirects; `setup.sh` runs under bash 3.2, and the installer's Docker prompt no longer shows mojibake.
- Workspace Git: a merge whose resolutions all match HEAD can now be committed; rebase conflicts label ours and theirs the right way round; the conflicts panel notes files too large to check and its Delete names unsaved edits in an open tab; a pending IDE layout change is saved at quit.
- Profile: a crash between a store's temporary write and its rename no longer leaves temp files behind forever (they are removed once a day old), and Remove my data and uninstall now delete 13 profile items they used to leave, among them `exports`, `session-shadow`, `operation-ledger`, `workspace-recovery` and the memory database's WAL files.

### Migration and qualification

- No schema moves in 1.6.1: canonical sessions stay at schema 26, the memory store at 10 and shell configuration at 59 (the Jenny chat's rules, digest switch and quiet hours, and the presence stamp are additive). The sidecar `API_VERSION` stays `2026-10-15`; Electron and its sidecar still ship together, and there are no Electron or Python dependency changes. New under the profile: `usage-rollup.json` (Home usage stats, schema 1), removed by Remove my data and uninstall and reset by Clear usage. Work-lease tickets are written outside the profile, in the repository's git folder (`jenny/leases/v1`) or, for a folder outside git, in the user cache folder (`%LOCALAPPDATA%\Jenny\leases` on Windows); neither Remove my data nor uninstall removes those folders. `session_export` writes only to Downloads.
- The candidate passed the full local CI gate (45 policy checks, 2,852 Node test files, 16,490 Python tests, 282 backend contracts, lint, typing, 92% sidecar coverage), the release-compat, hosted, browser HTTPS, soak and surface lanes, and the packaged-app smoke of the Linux build in a local Ubuntu 22.04 container (the Windows packaged smoke cannot run on the build machine while Smart App Control is enforcing). The real-app GUI suite passed 31 of 31 journeys after three tests were updated for Electron 45's clipboard, the new editor settings and read-only commands. Before the cut, the gate found one shipped bug, fixed above (the Jenny chat's terminal views).
- Not yet covered: a real-model pass of each new Jenny chat tool (a settings change and its Undo, a chat move and model change, a project create and fork, `app_view` while idle and while typing, an export, `terminal_read` and `terminal_run`); a scheduled check across sleep and wake and after a card edit; your rules allowing, asking and blocking on live turns; the real OS toasts and quiet hours; a "While you were away" digest after four hours away; read-only commands in Ask and Plan on a real model; a background test run with a mid-turn notice and a wake; two real chats and a Claude Code session colliding on a work lease; a real `/image` turn and Edit prompt; the Wide transcript, live reasoning box, composer tools panel, Your data sizes against Explorer, Home Usage and side panel actions at three widths and three palettes; the fluency of the new strings in the 18 translated languages; and the installed 1.6.0 to 1.6.1 upgrade on Windows.
- Windows remains unsigned. Linux packages and the Apple Silicon build remain experimental and were not retested on native hardware for 1.6.1.

### 1.6.1 download checksums

Published 2026-11-03 from public `4883c720` (private `88ad662b5`, tag `v1.6.1`): Windows installer,
experimental Linux AppImage and deb, and an experimental Apple Silicon DMG and zip. All four
release jobs were green on the build-only run and the tagged run.

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | 0e9f1f2b6c72f278210e737279e2a20e84b80060b08b7f92626336bbcf7956a4 |
| dist/Jenny-Setup-x64.exe.blockmap | c7147b6bc25c0c4074162b44415e3cd26f33f8e343d5ed12cb488ab8ecb047c9 |
| dist/Jenny-amd64.deb | d26fe6806c010b97c23eeb85f373f8542c1a0d7831d13a326f8b6c32a5bdecd6 |
| dist/Jenny-arm64.dmg | 2a25fae68408ec0a44ef8cd9ae25469003f14ea0b771dbba2fb25f27f9d873c7 |
| dist/Jenny-arm64.zip | 27adc0769b19d7271b2c4e6a6909c1995a3f8ff8d0765721f07e351d4c9a3bb7 |
| dist/Jenny-x86_64.AppImage | fbe2730c30b4266f04847807e00c56c2617b07f21904447dbd20d03933db1fe8 |
| dist/SHA256SUMS-linux.txt | ce98a56d82ebc6613f4acc8935fad8ac2026b37ace5e116383ea3e82724fd7b3 |
| dist/SHA256SUMS-mac.txt | a23c68783c49584a8b0a4264041270933eb0ac94f9617885a51d54744db5cdbf |
| dist/SHA256SUMS-windows.txt | 9d5ff61b9c5ef1029890f3e05b98cab076cb5d42e36ba0e1ce2fa344a17c72c9 |
| dist/latest-linux.yml | fde6a4f5216523dc5ea2b1b84056d0afd02619f67ae9e233a7ba5926a1e2a169 |
| dist/latest-mac.yml | fcbb58e54e02490fb1de64c56f8b1d9df44b9b038627f86d155e0f0d5e29ac36 |
| dist/latest.yml | e2f705e577790e108da7bb0ec0b671be44642a8d9ac423f327971ccf4ebe49d2 |

## 1.6.0 - 2026-10-27

Everything landed since 1.5.0, through private `main` on 2026-10-27: 314
commits over ten days.
The headline is Jenny as a desk you can talk to and send out: an always-there
Jenny chat that starts, watches, messages and stops your other chats under
permissions you grant, your own API keys for OpenAI, OpenRouter, Groq, an
Anthropic Console key or any compatible endpoint beside the local engines,
push-to-talk dictation that runs on your CPU, and a Workspace IDE that now
behaves like VS Code from the keymap to Source Control.

### Changelog

**Features**

- Bring your own model: Settings > Cloud models > Add a provider takes an API key for the OpenAI API, OpenRouter, Groq or an Anthropic Console key, or a custom endpoint on the Chat Completions, Responses or Anthropic Messages protocol. Discovered models are listed with Composer toggles, search and a per-model limits pin; the Composer picker groups each provider under its own label, and the first send to a provider waits for a one-time "Send to {provider}?" notice. Keys live only in the secure store and are never shown back to the interface. Claude is reachable by Console API key only, never a subscription sign-in. Kill switch `JENNY_ENABLE_API_PROVIDERS=0`.
- The Jenny chat: one profile-wide chat that sits first in the Chats list, cannot be deleted, archived or moved, and sees every project. From it Jenny lists your chats with a status each, reads a chat's transcript, stops a chat after your approval, messages chats and starts new ones, gets their reports back, and answers how-do-I questions about Jenny from a bundled guide. Its turns take a priority slot so it can answer while another chat holds the model. Kill switch `JENNY_ENABLE_PRIMARY_CHAT=0`.
- Jenny chat controls: the row menu gains Pause / Resume, Activity..., Reset chat... and Forget...; a paused Jenny shows a Paused tag and a notice above the composer. Activity (also `/activity`) lists what Jenny did across your chats and, on its Permissions pane, the standing launch permissions per project (optionally only while in Auto), the one-turn grants and the message grants, each revocable; the offer card to start a chat carries "Always allow Jenny to start chats in {project}". Kill switches `JENNY_ENABLE_PRIMARY_CHAT_CONTROLS=0`, `JENNY_ENABLE_PRIMARY_LAUNCH_PERMISSION=0`, `JENNY_ENABLE_PRIMARY_ACTIVITY_LOG=0`.
- Messages wake chats: a delivered message or a linked child's report now wakes the recipient (an idle chat starts a turn, a working chat sees the mail inside its current turn), with a depth cap of 3, at most 6 wakes per chat per 10 minutes, and no wakes on restart or Retry. A chat woken with a question replies to the sender, the sender finishes its own reply first, and the woken chat's answer comes back as a report. Queued sends and receipts live in the conversation: a queued message is its own greyed bubble with Queued, Withdraw, Paused or Restart engine under it, and a sent message shows Delivered, Sending or Couldn't deliver with Retry; a failed delivery gets a Needs you row. A send held behind another chat names that chat and offers "Stop it"; the stop approval card names its target instead of a raw id. Kill switch `JENNY_ENABLE_SESSION_MESSAGE_WAKE=0`.
- Linked chats: the New session card follows its child (running, waiting, reported, stopped, failed with Retry, archived) with a project, model and mode line; a child stopped on a turn budget resumes by itself up to five times before its parent is woken (`JENNY_ENABLE_CHILD_AUTO_RESUME=0`); a start that names a model that is not installed is refused with the closest installed ids, and a turn can no longer switch the engine onto an unknown model (`JENNY_ENABLE_MODEL_CATALOG_GUARD=0`).
- `/handoff`: Jenny drafts a five-section handoff note (Goal, Done so far, Files touched, Open issue, Next step) from the current chat, you edit it in the "Continue in a new chat" dialog, and a new linked chat starts from it ("Continued from <title>"). From the Jenny chat the dialog leads with a Project select, scopes the note to that project and flags mentions of other projects in amber.
- Push-to-talk dictation: hold the Dictate mic beside Send or Ctrl+Space anywhere in Jenny (outside other editors), speak, release, and the words land at the caret, never sent; a quick press goes hands-free (Enter inserts, Esc discards), with a live line and level meter inside the composer. Speech is recognized on your CPU (NVIDIA Parakeet TDT 0.6B v3 through onnx-asr), after a one-time 673 MB checksummed, resumable download from Settings > Dictation or the mic's first-use popover; the microphone is chosen in Settings > Dictation; audio is never written to disk or logged. European languages in this first version. Kill switch `JENNY_ENABLE_DICTATION=0`.
- Workspace IDE keys and palette: VS Code's default chords from one command table, Ctrl+Shift+P or F1 for the command palette, Ctrl+K Z zen mode, Ctrl+1..5 for views, Ctrl+\ to split, Ctrl+B for the side bar, plus palette rows for save all, revert, new file and folder, close all or other editors, word wrap, whitespace, sticky scroll, font zoom, focus terminal or chat, next and previous problem (F8, Shift+F8), Run Build Task (Ctrl+Shift+B) and Run Active File (Ctrl+F5). The status bar's language, indentation and encoding chips are clickable: a searchable language list with Auto Detect, Spaces or Tabs with size, detect and convert, and UTF-8 or UTF-8 with BOM. The ? overlay and the Welcome cheat sheet are generated from the same table.
- Workspace IDE editor settings: Settings > Editor gains Cursor and text, Indentation and Auto save subgroups (font family, cursor style and blinking, smooth caret, ligatures, bracket pair colours, indent guides, sticky scroll, folding, insert spaces, detect indentation, scroll past the last line, mouse-wheel zoom); Auto save offers After a delay, When the editor loses focus and When the window loses focus. A `.editorconfig` in the workspace sets indent, line endings, trailing-whitespace trimming and final newline per file. Hot exit backs up unsaved buffers and restores them on the next launch with a count toast; a file changed on disk since goes through the conflict flow, never a silent overwrite (`JENNY_ENABLE_IDE_HOT_EXIT=0`).
- Workspace IDE explorer, search and Problems: a Files filter (Ctrl+F in the tree), error and warning badges that roll up to folders, dimmed `.gitignore` files, Open to the Side (Ctrl+Enter) and file icons for 124 more extensions; search gains Whole word, files to include and exclude, and a history on ArrowUp/ArrowDown; Problems gains a text filter, Errors / Warnings / Info chips, Active file only, Collapse All and "Showing n of m". Run and test output render file:line links, and the output of tsc, eslint, pytest, Python tracebacks and Node stacks fills Problems; a rerun clears its own problems.
- Workspace IDE terminal: Ctrl+click file:line links and web links, find (Ctrl+F, F3, Shift+F3), Ctrl+Shift+C / Ctrl+Shift+V and a right-click Copy / Paste / Clear / Select All menu, a Terminal scrollback setting up to 25,000 lines, a 16-colour ANSI palette per theme, and shell profiles (pwsh, Windows PowerShell, cmd, Git Bash and WSL on Windows; bash, zsh and fish elsewhere) from the New Terminal split-button with Select Default Profile; terminals can be renamed, and Open in Terminal on a folder starts there.
- Workspace IDE Source Control: Open Changes and Open Staged Changes as diff tabs, Stage All, Unstage All and Discard All with one confirm, Amend with the last message prefilled, Sign off, a stash list with apply, pop and drop, Delete Branch, and history cards that expand to their files with per-file diffs and Copy hash. Gutter change bars open a hunk peek with Revert Change and Stage Change (Alt+F5 and Shift+Alt+F5 step through changes), and Settings > Editor > Advanced > Show inline blame paints the cursor line's last commit. Fetch, pull and push stay unavailable.
- Workspace IDE Outline view: an optional left view of the file's symbols (TypeScript and JavaScript, Markdown headings, Python classes and functions, JSON keys, CSS selectors, YAML keys) that follows the cursor, with Collapse All and sort by position or name.
- Workspace Git "Needs resolving": conflicted files get their own first group. Mark resolved stages a file, asks first when conflict markers remain (Mark resolved anyway / Open file), modify/delete conflicts offer Keep and Delete (to the recycle bin), clicking a row opens the file itself, Commit is disabled with "Resolve N files before committing." and Stage All skips conflicts.
- IDE tab strip and PDF viewer: tabs are rebuilt as an underline strip with file-type icons, a folder suffix only for duplicate names, one status slot (dirty, stale, pin, close on hover), git tint, wheel scroll with a +N chip and all-tabs menu, a Preview / File Map / Split / More toolbar, Keep Open on double-click and Close to the Right. The PDF pane gains PageUp/PageDown, Home/End and Ctrl+=/-/0, find options (match case, whole words, accents), an outline and thumbnails sidebar, an in-pane password prompt kept in memory for that tab only, page and zoom remembered per file, "Add Page N" in the composer's + menu and Ask Jenny over a text selection. Tools read PDFs faster too: page text is cached, `grep_search` searches PDFs by page and line, and scanned pages are OCR'd within a 12 s budget (`JENNY_ENABLE_PDF_PAGE_CACHE=0`).
- File Map Components: a Map view switch, Atlas | Components, draws the workspace as named boxes with import arrows, one level at a time, with drill-in and a breadcrumb, leaf file lists that hand a file to the atlas, and the tests, docs and other files beside the tree; Ask the Map gives the model the same component tree (`JENNY_ENABLE_FILE_MAP_COMPONENTS=0`). The Atlas opens readable on small maps, keeps headers legible, and gets a footer with findings chips, a colour key and "N files not mapped".
- Chats sidebar: Group chats By project or By date. Project headers carry a count, a collapse chevron, a + for a new chat in that project and a project menu; five newest chats show, then Show N more; a collapsed project shows one roll-up dot. Rows get one dot column (needs you, working, failed, unread), a fixed time slot that swaps for the menu on hover, and a guide line for linked children; the Archived tab drops its zero. The row menu adds Copy chat name, Copy chat ID, Copy project name and Copy project path, and the project header menu opens on right-click with Copy project name and Copy project path.
- Composer: the paperclip and Commands button become one + menu (files, screen capture, active file, commands, skills); the run-mode chip opens an Ask / Auto / Plan / Propose menu with a line on each; the context ring and the Session summary rail read one shared next-send estimate where 100% is the auto-compact point, and the rail bar marks it.
- Review findings inline: a review arrives as a findings list beside the tool row (severity, title, file:line chip); a row opens to the explanation and excerpt with Fix and Show in diff, the header offers Fix all, and Show in diff opens Changes > Working tree with each finding as a comment under its line. `/review` is a bundled read-only skill that drives it.
- Sub-agents: the drill-in reads Task, Answer (with Copy) and grouped Steps, and an Overview | Transcript switch shows what Jenny asked, the child's notes and answer, and its thoughts and tool calls as they happen; the child's answer to its parent may run to 2,500 characters, and the delegation contract now reaches the child.
- Context budget: the compaction point is judged from an exact count the engine reports (llama-server, NInfer) or a calibration carried from the last reply, so a 262k window compacts near 218k instead of 122k; managed NInfer offers a 192k window with the 8-bit cache beside 150k and 256k. A manual compaction shows the same row as an automatic one and leaves a divider in the timeline.
- Startup: the window appears at first paint, the chat list and the last chat load before the engine is ready, and a message sent while the engine starts waits in the outbox instead of doing nothing; the startup sky plays in full once per profile. On a 300-chat profile the window shows in about 1.2 s instead of 4.6 s and the last chat in about 2.1 s instead of 5.8 s; the packaged app shrinks from 285 MB to 94 MB of bundled code.
- Jenny CLI: the installer ships a `jenny` command (print mode `jenny -p "..."`, an interactive loop in the terminal with approvals and questions answered in place, `jenny sessions`, `jenny config`, `jenny doctor`, `jenny completion`, and `jenny mcp serve`, a read-only MCP server over your Jenny), and Settings > About & Updates gains a Command-line tool row with Add to PATH and Remove from PATH on Windows; uninstall removes the entry.
- Smaller additions: a generating image develops in place (skeleton, then live preview frames, with the phase and a Stop button in the caption); the Tasks rail shows one-line rows under All / Open / Done with All as default; running tool rows breathe and the sprite shows make and run.

**Reworks**

- Electron moves from 43.1.1 to 45.0.0. Main-process clipboard writes go through one adapter over Electron 44's asynchronous clipboard, and the sandboxed preloads are pinned to Electron 45's module rules.
- Security hardening of the tool boundary: an allowlisted shell tool is admitted by bare name from PATH only, and a command whose argument names a path outside the workspace root asks first; shell children never resolve a bare name from the workspace folder; approval cards for commands, scripts, Python and file writes show the exact decisive fields (up to 32 KiB, failing closed above) and the approval is denied if the arguments change underneath it; a non-interactive send never pre-grants approvals; credentials are stripped from child environments before any allow pattern; one allowlist of document and media types governs Open in default app; `file:` requests that name a remote host are cancelled; `fetch_url` sniffs untyped bodies and sanitizes XHTML; an MCP row cannot replace the builtin tool server; the Windows short-name bypass of reserved paths is closed; `git_status` and `git_diff` ignore submodule filters. The operation ledger uses an OS advisory lock, and tool argument scanning runs once per call instead of three times.
- Persistence: a damaged chat index, chat file, Home journal or portable-preferences mirror is moved aside as `.corrupt-<timestamp>` instead of being overwritten, a memory database with damaged pages is refused before anything writes, a damaged text byte reads as U+FFFD instead of failing every read, and a configuration read as an old version no longer loses the Workspace IDE preferences, open tabs or expanded folders.
- Settings restore carries the portable preferences (tools, memory, language, feature switches, notifications, editor, Home, skills, subagent routing, safety) and may tighten safety but never loosen it; approval rules show the project name and the match in words. Remove my data and uninstall also delete the hot-exit backups and the compile cache.
- Tool lifecycle: one contract lookup for builtin and MCP names, argument repair as an allowlist, linear-time tool-call parsers, a reply that sanitizes to nothing is asked once more, redaction knows `sk-` keys, PEM blocks, URL credentials and named secrets, `edit_file` keeps untouched line endings in mixed files, and the loop nudge after a tool failure is marked as harness text so templates no longer show the model phantom user messages.
- The Home ask line is a plain launcher into the main composer (the duplicate model, effort and tools controls are gone), the legacy composer Commands popover is retired in favour of the + menu, and the chat directory tools are offered only to the Jenny chat and chats with linked relatives.

**Fixes**

- Jenny chat live runs: a child started on another model no longer leaves the Jenny chat on that model; an engine switch no longer re-brokers the old model; the wake reply no longer appears twice; "Preparing a new chat" and "Woken by a report" are quiet notes instead of your own bubbles, and their Retry is refused; Reset no longer fails while a paused turn exists; a failure Retry admits queued mail; a turn no longer dies when another chat holds the model between its tool calls; a child reporting back no longer freezes the app for seconds while NInfer relaunches; the New session preparation deadline starts at the model's first output; a reopened chat draws text ahead of the tool row it introduced; Diagnostics no longer raises warnings on a healthy launch.
- Approvals: the model echoed private attribution keys back in its tool calls, so every approved `run_command` was denied as mismatched; the keys are stripped before signing. A one-off-only tool can no longer persist an always-allow grant.
- Engines and tools: a server that rejects JSON mode gets one retry without it, so memory reflection and suggestions stop failing every turn on NInfer; the builtin tool server sees Windows machine facts again (CMake's Visual Studio generator works); `fetch_url` retries 408, 425, 429 and 5xx, accepts `+json` and `+xml` content types, and treats other 4xx as the site's answer; app quit no longer re-brokers the sidecar to a server it just stopped.
- Timeline: no tail snap when a tool row replaces the activity row; the response dot centres on the first text line; a running delegate no longer charges a full timeline render per activity frame; the composer ring keeps the next-send scale during a reply instead of dropping mid-turn; a row-order check logs any turn painted out of canonical order.
- Chat send: an edit while the chat is busy is rejected instead of queued as a new message; edit, regenerate, retry and handoff no longer consume the draft or its mentions; a queued send blocked by compaction stays queued; a rejected cancel releases the Stop hold; each keystroke costs three forced layouts instead of five.
- Settings: the setup progress card paints and reads 100% on a healthy setup; the Account line updates without a reload; Remove model keeps its status and focus; untouched optional setup rows read "Not needed"; navigation no longer runs twice or re-asks the personality confirm; the Editor Advanced fold stays open while editing; text fields commit trimmed; ChatGPT sign-in no longer sticks on "Waiting for browser"; Settings does not render while hidden and a model download repaints at most once a second.
- Shell and window: locking a streaming chat now stops its turn; the command palette's count, legend and scope chip render again; a saved maximized window is restored at first paint; a narrow window or zoom no longer shrinks the chosen sidebar width for good; held chords fire once; opening or closing a side panel no longer moves the reader; error text uses each palette's danger colour.
- Chats sidebar: "Show in Chats" works in project grouping, the active chat always has a row, collapsed-project dots repaint on runtime changes, and tool and approval events no longer force a structural re-render.
- Workspace IDE: chords reach the view with focus parked on the body or top rail but not behind an open dialog; sub-folder terminals resolve links against their folder; a closed file is no longer counted twice in Problems; a hot-exit restore onto a changed file pins the save to conflict and Close without saving drops the backups; 0 px editor groups come back when focused; `.editorconfig` never overrides a status-bar pick; one auto-save timer per path; a refused close shows a toast; a failed Git status keeps the last snapshot; mixed-EOL hunk applies are refused; quick open ranks a bounded top N.
- DOCX pane: documents under tracked changes open read-only until "Edit anyway"; edits in runs that mix text and drawings land in the right place; image resize writes valid XML; pasted control characters and lone surrogates are rejected; new numbering starts at 1; Enter and paragraph merges patch in place and images render from object URLs, so a keystroke costs about 71 ms instead of 1.3 s on a 2,000-paragraph document.
- PDF pane: an armed editor mode no longer swallows Backspace, Delete, Ctrl+A/Z/Y and the clipboard in the composer and other editors; dirty state follows the annotations; the find readout updates; an encrypted PDF saves and reopens with its password.
- Home: "Save all events" keeps the series anchor; rail month navigation no longer sticks; week blocks line up on DST days; `calendar_list` ranges cover whole days; Home repaints once per new minute while visible; a pinned note's failed save keeps your draft; turning Markdown on or off shows and hides the Preview toggle.
- Memory, image and misc: a Plan Mode prose plan is detected only when most items start with a step verb; Word documents continue by cursor through `read_file`; OCR uncertain items use the word; the Atomic Burst effect no longer slides with the pointer; uninstall removes the compile-cache folder; a Jenny launched into a read-only runtime store says so instead of "The runtime didn't accept the message".
- Dependencies: Pillow 13.0.0 (for the security advisories against 12.x), pydantic 2.14.1, AnyIO 4.15.1, certifi 2026.10.23 and PyInstaller 6.22.3 in the packaged Python runtime; onnx-asr 0.12.0 joins the media site for dictation; @xterm/addon-search 0.16.0 and @xterm/addon-web-links 0.12.0 for the terminal.

### Migration and qualification

- Canonical sessions move from schema 25 to 26 (a durable role marker for the one Jenny chat) when 1.6.0 first opens a profile; a 1.5.0 profile opens and migrates in place. Export anything you care about before upgrading, and do not point an older build at a migrated profile as a rollback: it does not know the marker and would demote the Jenny chat to an ordinary chat. The memory store stays at schema 10, shell configuration at 59 (the API provider, Jenny chat, dictation and editor-preference blocks are additive; a Jenny chat block written by a newer build is kept as is and never honoured for permissions), the MCP connection file at 2, tool configuration at 2 and the diagnostics schema at 1. The sidecar `API_VERSION` stays `2026-10-15`; Electron and its sidecar still ship together. New under the profile: hot-exit backups (`workspace-backups`), the dictation model (`engines/speech`), a compile cache and two derived caches (the active-turn marker and the packaged sidecar probe), all removed by Remove my data or uninstall; provider API keys live in the secure store and are left out of exports and portable preferences; hot-exit backups are left out of settings export.
- Electron moves from 43.1.1 to 45.0.0; the packaged Python runtime takes Pillow 13.0.0, pydantic 2.14.1, AnyIO 4.15.1, certifi 2026.10.23 and PyInstaller 6.22.3, and the media site adds onnx-asr 0.12.0. `filelock` is held at 3.25.0 and `python-dateutil` at 2.9.0.post0 on purpose.
- The candidate passed the full local CI gate (45 policy checks, 2,729 Node test files, 15,774 Python tests, 282 backend contracts, lint, typing, 92.00% coverage) and strict packaged smoke. Automated real-app passes covered the Workspace IDE parity surfaces at 1455 px and maximized on the slate, night and day palettes together with the GUI suite (seven live findings fixed), and live runs of the Jenny chat starting, messaging, waking and stopping other chats on local models through the week produced the Jenny chat fixes above.
- Not yet covered: a real-key turn with a tool call and a cancel on each provider protocol, an OpenRouter and a custom-endpoint turn, and how 401 and 429 answers surface; a real-microphone dictation run, the microphone-permission-off check and the packaged media-site build with its latency; a hands-on review of the new Workspace IDE, tab strip, PDF, Source Control, File Map, Chats sidebar, composer, review-findings and Jenny-chat surfaces at three widths and three palettes; hot exit across a workspace switch and a full backup store; a real-model `/review`, delegate run and a live chat crossing 200k tokens; the `jenny` command on an installed Windows copy; the fluency of the new interface strings in the 18 translated languages; and the installed 1.5.0 to 1.6.0 upgrade on a separate Windows account.
- Windows remains unsigned. Linux packages and the Apple Silicon build remain experimental and were not retested on native hardware for 1.6.0.

### 1.6.0 download checksums

Published 2026-10-27 from public `2c97b0ef` (private `12d093d5a`, tag `v1.6.0`): Windows installer,
experimental Linux AppImage and deb, and an experimental Apple Silicon DMG and zip. All four
release jobs were green on the tagged run.

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | d62ab86877dee368a942c7b08d56e1949920ea2905d1fa505a894ed84cc84c22 |
| dist/Jenny-Setup-x64.exe.blockmap | 4c7c7b245ec7f9d01f2760e6a9516bbb7d2036f532f47b86130a0fbca7733174 |
| dist/Jenny-amd64.deb | 1919c8e55e9a32fd5fa5f7b4610c3fae7ea7dc40dbb306a5ee1e93430fdd8179 |
| dist/Jenny-arm64.dmg | 870c3e81e13301bfca75adb046b7332f86b18927982d3c35c876323fbd620a78 |
| dist/Jenny-arm64.zip | e45ac15f2e20a101f3d0f7f97389efda052616e4b382e65781d04347e5beea01 |
| dist/Jenny-x86_64.AppImage | eabd8146e29c89163d1910807dd6c2e48b04e2565f64eb3b565e2d960882927e |
| dist/SHA256SUMS-linux.txt | 69b383a111f6cdce27651d8a4a1d5bad61e9f37a3b442b23111b7bc7ffaa102d |
| dist/SHA256SUMS-mac.txt | 482bf59c2505fa6836edfd4cd6bfe59b1af91c42160e6ab5d7e5cdeacc1e0ecf |
| dist/SHA256SUMS-windows.txt | 3cf966b7c5736740f94597980463ec1827f593fc0ad03d06978b06a0fecc6af0 |
| dist/latest-linux.yml | 9b4780af735164dd9246f74064a7e93a22670c5d470c7730d508ad3e1447a7f8 |
| dist/latest-mac.yml | aab781e01a12a22029f1f8fad7ea0ee3951c83c421f9595c2501b3991032bf98 |
| dist/latest.yml | 9360aa3a03dd8bd9003dfedc445139761c8edc81fdc7eecefd36071cf94a90b1 |

## 1.5.0 - 2026-10-17

Everything landed since 1.4.0, through private `main` on 2026-10-17: 236
commits over nine days, including a two-day live-app gate sitting over the
shipped surfaces. The headline is memory that carries across chats: Jenny
remembers, corrects and forgets notes with a receipt and Undo for each change,
takes notes on her own while the model is idle, and can look back over your
earlier chats.

### Changelog

**Features**

- Memory across chats: a `memory` tool remembers, updates, forgets, recalls and lists notes, and every write shows a chat chip with Undo. Project memories stay in their project, "Ask before Jenny saves" queues a proposal instead, and a memory marked always-on rides every prompt. `/remember`, `/forget` and `/memory` work from the Composer. Kill switch `JENNY_ENABLE_MEMORY_V2=0`.
- Automatic notes: after the local model has been quiet for 30 seconds, Jenny reads back over a finished chat and saves notes, shown as "Jenny took a note" (or a folded "Jenny took N notes") with Undo per note; a new chat turn preempts the run. The "Jenny takes notes automatically" switch and the per-chat "Don't remember this chat" opt out.
- Settings > Memory is rebuilt: one list per scope (General, then each project) with search, an always-on switch per row, Edit, Forget (with Undo) and Erase now, Forgotten and History folds with Restore and the last 50 changes, Export as Markdown, and Open USER.md / Open MEMORY.md.
- Looking back: `conversations_recent`, `conversation_open` and `conversations_search` list, open and search the project's earlier chats, and a recap line from recent chats rides the prompt. An embedding-assisted hybrid recall is included but off by default (`JENNY_ENABLE_MEMORY_HYBRID_RECALL=1`).
- Linked chats: Jenny can offer to split work into a new chat. "New session" has her write a handoff, starts a linked child from it, and the child reports each finished turn back to its parent. The sidebar nests children under their parent and `/linked` lists them.
- Messages between chats: "Send to chat" delivers one exact text that the destination includes in its next turn. The model's `session_message` tool needs a one-off approval of the exact bytes or a seven-day grant you create with a purpose; both can be reviewed and revoked.
- Inline Git and command proposals: Jenny proposes a Git action or an exact command as a card in the chat. Test first, Commit and Run execute exactly what was proposed through the ordinary approval path, native or Docker; Plan mode, read-only chats and offline lockdown refuse Run.
- Chat workspace: the reading width follows its pane (Narrow or Standard); each pane gets a session rail with Environment, Context, Outputs, Changes and Background tasks plus live generation speed and GPU figures; the next-send context preview follows the current chat.
- Sub-agents: Settings > Subagent routing sets each provider's default model and effort, preferred and allowed models and a maximum effort, and the monitor shows a child's live response and tool steps as they run.
- Managed NInfer (Windows, RTX 5090): Settings > Models recommends NInfer on an eligible card and sets it up with one button (pinned runtime and Qwen3.8 27B NVFP4). A 150k window with an 8-bit KV cache is the default and 256k is offered; MTP drafting and Qwen3.8 vision are on with Tune toggles; an opt-in power and temperature watchdog stops the server at your thresholds. Kill switch `JENNY_ENABLE_NINFER=0`.
- MCP prompts and rea: an approved connection's prompts become `/<server>-<prompt>` Composer commands that attach the fetched prompt as a chip. Settings > Extensions gains a Windows "Reverse engineering (rea)" preset with a consented, hash-pinned managed install and a "Check readiness" probe, read-only tags on tools that claim it, and an opt-in "Read-only tools run without asking" switch per connection.
- Images: a rebuilt full-screen viewer with Previous/Next over the chat's images, generation details, Copy, Save as and Show in folder, and an edit mode for generated images. Generated, attached and Python-output images all open it.
- Conversation transfer: Settings copies a chat between Jenny and Codex with its attachments and image context, within size limits.
- Linux setup: the Ollama step recognizes an Ollama that is already running (your own process, a system or user service, a Snap or a Docker container), shows its version, and offers Upgrade this Ollama, Stop it for me or Use Jenny's own Ollama.
- Managed llama-server shows a measured prefill progress ring (`JENNY_ENABLE_PREFILL_PROGRESS=0`), and the stream activity row names the plan or the next step instead of a generic throbber.
- Diagnostics opens on one status line and a Needs attention list with a next step each, puts Runtime and Performance first, gets a message-first Activity log with an inspector, and counts every project's memories.
- Activity panel (default off, `JENNY_ENABLE_ACTIVITY_MONITOR=1`): one Test Runner monitor shared by Chat and Workspace.
- One-command install scripts ship in the repository: `install.ps1` for Windows x64 and `install.sh` for Linux x64 and Apple Silicon, pinning the latest stable tag and verifying its checksums. They stay marked pending in the README until verified from the public URLs.

**Reworks**

- The memory store is rebuilt at schema 10 with an operations ledger behind every write, undo and restore. The "Remember this?" toast, regex memory capture and response-style injection are retired; deleting a project archives its memories instead of moving them to General; the inline MEMORY.md editor gives way to Open MEMORY.md; a project chat's Notes slot shows the project notes.
- Chat and catalog indexes are derived data: rebuilt rather than archived or restored.
- Shell commands run in a non-interactive environment (no pager, editor or credential prompts), and truncated output keeps its head and tail.
- Compaction stubs old tool output first and leaves a `recall_tool_output` handle, lists the files a turn wrote, and retries a summary that was cut off. `edit_file` accepts trailing-whitespace, typography and indentation differences when exactly one span matches, and the loop detector tells a repeated call from one whose result changed. Each can be turned off with `JENNY_ENABLE_<KEY>=0`.
- MCP connections: rows carry an optional environment, memory and process limits and request and inspect timeouts (configuration schema 2); longer descriptions and deeper schemas are admitted; a server is reused across configuration reloads unless its own settings change.
- Owned processes and background jobs are recorded in a profile ledger and handed off across a sidecar restart instead of being orphaned.
- The semantic catalog moves to schema 3 (one automatic re-extraction): citations carry page or line locators, and truncation or an embedding failure shows as a coverage notice. The context panel's Artifacts list retires in favour of the session rail.

**Fixes**

- MCP server tools called from the desktop app were rejected as unavailable; they now run through the same policy, approval and read-only checks as built-in tools.
- Tool calls: a call the model writes as text for a tool the turn did not offer is recovered; a text call followed by a made-up result is shown, not run; an empty malformed call reaches the repair retry; llama-server tool schemas drop top-level `anyOf`, so `write_file` no longer arrives with empty arguments.
- Stops: a reply that hit the length limit says it was cut off and the budget used up, and after the tool cap a complete prose answer says it was written without further tool calls instead of reading as unfinished.
- Models: a managed llama-server or NInfer id is never sent to Ollama; connected Codex CLI models appear in the Composer picker on any engine; a library folder with several GGUF quants lists each; an image sent to a model without vision is blocked before the load; a streaming-error toast clears when a later turn completes.
- Python charts render live and after a reload, and figures closed after `savefig` are captured.
- Propose mode and Changes: a settled proposal row offers Review suggestion, every Review button opens the side panel and its diff has line styles, and a failed Undo is resumable. On Windows a restore creates directories through a held parent handle, file trees are removed without following junctions, and a blocked pipe read is cancelled before a command's pipes close, so a foreign holder of its output no longer freezes Stop.
- Timeline: the Answers view no longer slides run summaries at the end of a reply, a keyboard view switch refreshes the toggle's tooltip, and the boot-curtain starfield scales with the window.
- A message sent while the desktop Docker command sandbox is still starting or changing shows a calm "Command sandbox is changing" notice and keeps the draft.
- Open With works on Windows accounts with a restricted PowerShell execution policy; unsaved editor buffers are checked when the app quits; the Workspace DOCX editor no longer re-serializes the whole document on every keystroke.
- A rotated ChatGPT credential stays authoritative when its save fails, and a secret that cannot be decrypted is kept rather than deleted.
- Imports bound every message field and drop unknown keys; knowledge citations validate their locators and PDF retrieval keeps its coverage and source identity.
- Linux: a packaged sidecar is stopped through its interpreter rather than its bootloader alone, and a cancelled Ollama install restores Jenny's engine exactly once.
- An image-engine render that clean-up cannot prove ended offers a confirmed "Clear anyway" instead of holding the GPU.
- Dependencies: DOMPurify 3.4.16, AnyIO 4.14.2 in the packaged Python runtime, KaTeX 0.18.10 (shared with Mermaid 12.2.0, which keeps Jenny's Dagre layout and classic diagram look).

### Migration and qualification

- Canonical sessions move from schema 24 to 25 (coordination, proposals and linked-chat records) and the memory store from schema 8 to 10 (operations ledger and recall vectors) when 1.5.0 first opens a profile. Export anything you care about before upgrading, and do not point an older build at a migrated profile as a rollback. The sidecar `API_VERSION` moves from `2026-08-17` to `2026-10-15`, so Electron and its sidecar must ship together. Shell configuration stays at schema 59 and the diagnostics schema at 1. The MCP connection file moves from schema 1 to 2 on its next change; the semantic catalog and conversation indexes are rebuilt caches.
- Deleting a project now archives its memories; a forgotten memory from a deleted project can be restored into General or a live project from the Memory page. Existing memories keep their text and are mapped onto the new kinds.
- The candidate passed the full local CI gate (45 policy checks, 2,453 Node test files, 13,943 Python tests, 274 backend contracts, lint, typing, 91.41% coverage) and the authorized 31-case GUI suite; the final clean candidate passed a clean Windows build, strict packaged smoke and updater-asset verification. Real-model passes on a local 9B model in the actual app covered the Memory page, recall and conversation search after a restart, automatic notes with Undo, preemption and crash recovery, linked-chat handoff, reports and restart recovery, message approval, deny and scoped grants, Git Test first and Commit, native and Docker command proposals with lockdown, stop and restart, startup-refusal recovery, and a plain 1.5.0 export restored into published 1.4.0.
- Not yet covered: an installed 1.4.0 to 1.5.0 upgrade on a separate Windows account, native keyboard and IME input and a visual review, and the fluency of the Arabic and Polish interface text. Hybrid (embedding) memory recall stays off by default. NInfer's wider performance and GPU-contention behaviour and the rea live-model pass are not qualified.
- Windows remains unsigned. Linux packages and the Apple Silicon build remain experimental and were not retested on native hardware for 1.5.0.

### 1.5.0 download checksums

Published 2026-10-17 from public `88c12da` (private `cd737d318`, tag `v1.5.0`): Windows installer,
experimental Linux AppImage and deb, and an experimental Apple Silicon DMG and zip. All four
release jobs were green on the tagged run.

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | f6ce1faee750e62ce5af8a31e31cd8fd581c836d820bf0305983273da96ff958 |
| dist/Jenny-Setup-x64.exe.blockmap | eedae6e93d270210f1b87c29546a7b29526a6ea15307df93e8d8a0004b918e1e |
| dist/Jenny-amd64.deb | fef5ae67d14a71a114395c2497024f279ec82dd70fa32d2a71b341e5ce6c5dd2 |
| dist/Jenny-arm64.dmg | f1265d1346456b513cadcf329de3dac40ab74b2a427d40786c21886c1e35d887 |
| dist/Jenny-arm64.zip | f5bb5ae9781b080d191f8817149976302487b7c24a10493aaa242c53110d0597 |
| dist/Jenny-x86_64.AppImage | fec28c9b60b4e38dafc8e3edcd8c495c50a45d2cc7b21912149efa6c416aa372 |
| dist/SHA256SUMS-linux.txt | 5e67b98d052b91967adba920f28144a9dfd7a1c9d12dac8576516e8689b9e499 |
| dist/SHA256SUMS-mac.txt | cb506fc41a15a91abcefebbb5822ed39eee32cee6a90a81a670b9da59903a151 |
| dist/SHA256SUMS-windows.txt | 71f992d18c7d66ed3e61dcdfd0601b057f12beea33b2e27600d37784d92badec |
| dist/latest-linux.yml | 6e9910cb8836b3f6a01e3be0f677565817bd40497ca5bac86b03c05ee4d851d7 |
| dist/latest-mac.yml | 22543edc593a9e5806ec5902722e8c5a426a1ea41509c94254d0fa9655b1032b |
| dist/latest.yml | e5f0386afca4e738ce6c9ddf43adafb9582db69b322f403fe15d7de6ffc6bc13 |

## 1.4.0 - 2026-10-08

Everything landed since 1.3.1, through private `main` on 2026-10-08: 226
commits over three days of building projects through Jenny, a Linux testing
round on Debian 13, and six read-only audit passes over the tree. The headline
is Propose mode: Jenny proposes exact code changes and you accept them before
anything is written.

### Changelog

**Features**

- Propose mode: a run mode in which Jenny proposes exact file changes instead of making them. The Changes view shows them beside the editor, grouped with their dependencies and a "Needs attention" list; you comment, accept or reject, and nothing touches the disk until you accept. History keeps Undo and Redo for what was applied.
- Workspace panel system: every panel can be moved anywhere; editor groups each carry their own terminal, changes and chat; up to four terminals; Run and test output open as task tabs; a chat or terminal can be bound to an editor group so its diffs land there; two Workspace chats side by side.
- Project task board and project notes: tasks are scoped to the open project (with a "Show tasks from" menu), and Jenny keeps per-project notes through a `project_notes` tool with an attribution journal and one-click undo. The Notes rail lights a dot when Jenny writes.
- Semantic catalog: bring your own embedding GGUF and Jenny builds a passive index in its own small llama-server (CPU by default, never evicting the chat model), only after 30 seconds of idle. `knowledge_search` fuses grep with the vectors and falls back to grep. Kill switch `JENNY_ENABLE_SEMANTIC_CATALOG=0`.
- Changes view with History, Undo and Redo replaces the IDE Changes panel. Commands, scripts and `python_execute` report the workspace files they changed as reviewable diffs, scripted tools get a checkpoint before they run, and checkpoints also capture untracked files.
- A failed model load now says why (a classified cause with the matching fix) on the model library row, the Composer chip and Diagnostics, and the Home hero follows the model state: no model, downloading, failed, ready.
- ChatGPT sign-in offers to paste the redirect URL when the browser does not return (10-minute window, single use).
- The project pill sits on the Composer bar and is accented when the chat filter hides the open chat; editor tabs are restored where they were; every icon-only button carries a label.
- Settings > Models shows the context window Jenny loads, not the estimator default. Diagnostics leads with a plain explanation and one action per issue, with the resource rows below.

**Reworks**

- Chats are saved by appending changes to a journal instead of rewriting the whole file, and the chat index is journaled too. A torn tail or a newline-less last record is repaired on read. Canonical sessions move from schema 22 to 24.
- Reasoning streams as deltas by default (`JENNY_ENABLE_REASONING_WIRE_DELTAS=0` restores whole-panel updates).
- Local engines get a prefix-stable request layout: the per-turn context rides in a trailing row, so llama-server reuses the prompt prefix on follow-up turns (prefill in well under a second instead of 20 to 40 seconds on a 9B model).
- The plugin platform is removed. Settings > Extensions shows skill folders and MCP servers; a profile with an old `plugins/` folder starts clean; an old image chat opens read-only with a notice.
- A reply that restarts folds its discarded draft instead of showing a "restarted" marker.
- Settings page scripts load on first open and the Settings page paints only while it is active, so Jenny holds less memory in a long chat.
- Shell commands: launch vectors hidden behind safe-looking names now need approval; the character-count token fallback keeps 30% headroom; an oversized compaction row is split into bounded pieces.
- The update check uses the system proxy and certificates and logs why it failed.
- Linux: Ollama runners orphaned when the app dies mid-shutdown are reaped at the next start.
- The 18 non-English interface languages had a correction pass (model-authored; a native speaker's look is still welcome).
- Housekeeping: 27 always-on flags collapsed, the legacy sidecar live-stream and vision paths retired, dead IDE preview paths removed, duplicated helpers folded into shared modules.

**Fixes**

- Session export redacts secrets in every exported text surface, and six IPC channels that skipped trusted-sender authorization now check it.
- File access: context reads verify the opened handle against the authorized root, atomic writes pin the validated parent directory, non-regular workspace entries are rejected, `edit_file` refuses reserved `.jenny` state in any letter case, and a redirected scratch directory is refused before any write.
- Chat timeline: every text group of a message is kept, a re-asked approval stays pending, a question's receipt survives the reducer, a failed reply shows its text once, typed HTML entities show as typed, and a tooltip never lingers for an element that left the page.
- Ollama: an unload evicts only when no engine holds the model, a pull that passes its deadline closes the socket, the tools-disabled fallback keeps error terminals, and non-streaming tool calls return the provider's finish reason.
- llama-server startup refuses to spawn beside an orphan whose kill is unconfirmed.
- A failed session migration no longer writes stray chat files, a briefly locked chat file is not treated as corrupt, and an import with duplicate message ids is rejected before anything is written.
- A memory whose text exceeds the new limits survives the memory-store migration; audio attachments derive their type from the bytes.
- Visible final replies get their own size ceiling instead of the 16k tool-output cap; tool output is normalized before control tokens are stripped.
- Paused approval cards, the queue strip and Runs no longer offer a Resume the scheduler would refuse.
- A suggestion diff on a minified file renders inline, and the diff tab reveals the change in both panes; `grep_search` shows a window around a match on a long line; `preview_test` accepts Spacebar.
- Retention keeps tool-result media that persisted turn events still reference; a successful provider fallback resets the failed attempt first.
- Diagnostics wording is consistent ("app launch"), and a cut "Retained caches" label ends with an ellipsis.

### Migration and qualification

- Canonical sessions move from schema 22 to 24 (23: the session journal; 24: suggested changes). A profile is migrated when 1.4.0 first opens it and chats are then saved as journals; an older build opens such a profile read-only, so export anything you may want to edit in an older build before upgrading. Shell configuration stays at schema 59, sidecar memory at 8, diagnostics at 1, and the sidecar API at `2026-08-17`.
- Propose mode, the Workspace panel system, project tasks and notes, and the semantic catalog were qualified by scripted real-app passes at three window widths and by the full local CI gate on the cut head. The maintainer's own hands-on session in Propose mode on a local model is still outstanding, so treat Propose mode as new.
- The Linux items were built from a Debian 13 testing round on 1.3.x and have not yet been retested in a packaged 1.4.0 Linux build. Two items from that round (a Codex CLI Experimental group in Settings and a "Working in Codex CLI" turn) are not in this release.
- Windows remains unsigned. Linux packages remain experimental. macOS remains experimental and has still not been run on a real Mac.

### 1.4.0 download checksums

Published 2026-10-08 from public `08a56e0` (private `a3524ddc3`, tag `v1.4.0`): Windows installer,
experimental Linux AppImage and deb, and an experimental Apple Silicon DMG and zip. All four
release legs were green on the tagged run.

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | 25309674d44cf99809ec4d4ff7ccfcfafdd5e4304f2be0a49b180216c0535b8d |
| dist/Jenny-Setup-x64.exe.blockmap | 08fc66dd3c06f5948e833d0c00de112233213d0054f72feeb03c31879b9d1266 |
| dist/Jenny-amd64.deb | c5dfeedd227b44bff6a98550711f971e7eac2a35261cc18e41dc663a888e947c |
| dist/Jenny-arm64.dmg | bb1a3b5fd162ac6640ca8586dd9602462c02f2beda2400362ad90eed26a9c67f |
| dist/Jenny-arm64.zip | d4b26966e7aea0b176ee28a818b01db4ac2422c7896b3b5b19eb9b3917f15fa5 |
| dist/Jenny-x86_64.AppImage | f0bd2df3c03be71b730d2b567a86da6426ee3e910e132b3a7bdb55108f6bb615 |
| dist/SHA256SUMS-linux.txt | 202fbbf002293f3517ea6dbc63ba3138a500af726938fd37d528d711f85e79f4 |
| dist/SHA256SUMS-mac.txt | c9f8d33470b55ee34a4722dde3559bcc658f271107a67b8391b4ae183e8d0192 |
| dist/SHA256SUMS-windows.txt | 3cbb6007a9454047d594437a6250771a7ce963f6c3fec43c209c9acf7534982d |
| dist/latest-linux.yml | fd8dcde64d66df5d9156b5aa53e5bbd87c28745253c4159c9bed44b385d608d2 |
| dist/latest-mac.yml | d5b654caefb9783217f28c815529c3c96f6140ff43bbcfaf09cc23866b66100b |
| dist/latest.yml | 989eaf5a5a85ae34b3ada7fed8dce323ac008198825641bc92cbf9f66a21936a |

## 1.3.1 - 2026-10-05

A fix release on 1.3.0. Most of it comes from a week of Linux testing in the
packaged app and from building real projects through Jenny.

### Changelog

**Features**

- Thinking levels are detected per model on llama-server: a model whose template only has a thinking on/off switch now offers None, Low, Medium and High.
- A resolved approval stays in the chat as a one-line receipt ("Allowed once", "Denied" and so on) instead of disappearing.
- `preview_test` can read back named elements after its clicks, and warns when a page loads files the in-app Preview will not.
- `workspace_present` tells the model what the Workspace actually did with its request: shown, prompted, dismissed or failed.

**Reworks**

- Linux and macOS: every shell command runs under a small supervisor process that confirms nothing is left running before the next tool starts. This adds about 0.1 seconds per command on Linux.
- Codex CLI (experimental): tool requests travel as a structured reply instead of text markers, and Jenny's approvals still gate every tool.

**Fixes**

- Linux and macOS: after any shell command, later tools were refused until Jenny was restarted. They keep working now.
- Setup no longer reports a local model as ready when none is reachable, and the first Ollama load uses the context size saved for that model.
- The chat no longer jumps when an approval is answered, a reasoning panel closes or the end of a live reply gets shorter.
- Text written before a tool call stays above the tool's card after the turn ends and when the chat is reopened.
- `preview_test` rejects misspelled arguments instead of reporting a test with no interactions as a success, and its result says which clicks and typing landed.
- `edit_file` and `workspace_present` examples include the fields their handlers require.
- Typed backslashes are kept in your own messages.
- Work left at "stop requested" from an earlier run is retired at restart.
- A turn that times out before any output no longer says a model was loading when the route is remote.
- Diagnostics issue details no longer overlap at the default window size.
- Polling a background job that was stopped is no longer reported as a tool error.

### Migration and qualification

- No schema or API changes: shell configuration stays at schema 59, canonical sessions at 22, sidecar memory at 8, and the sidecar API at `2026-08-17`.
- Windows remains unsigned. Linux packages remain experimental; the process fix was retested by hand in a packaged Linux build on Debian 13.
- macOS remains experimental and has still not been run on a real Mac. No unprivileged mechanism on macOS can prove that a command left nothing running, so cleanup there is best effort and labelled as such in the command's result. A process that detaches itself and also clears its environment can be missed.

## 1.3.0 - 2026-10-04

Everything landed since 1.2.0, through private `main` on 2026-10-04. The work
drafted as 1.2.1 ships here; there was no 1.2.1 release.

### Changelog

**Features**

- Two chats side by side: split view gives each pane its own timeline and composer.
- Choose how much of a turn to show, per chat: Answers, Thinking or Everything.
- ChatGPT sign-in is built in, with a Cloud models group in Settings > Models.
- Bring your own image models; generated images appear inline with save, copy and open.
- A live activity dot on the timeline shows what Jenny is doing.
- The subagent monitor lives in the artifact panel, with a list and per-child details.
- A reply waiting behind another chat says so; a failed command shows its exit code, and a timed-out one reads "Timed out".

**Reworks**

- Settings is reorganized: grouped rows, saved-value acknowledgement, save failures shown at the control.
- Diagnostics gains run-scoped issue and trace navigation; Runs moved there from Settings.
- Long tool-heavy turns stay responsive, and the Workspace IDE loads on first use, so Jenny holds less memory.
- Chat width: Standard (1100px) is the default; Narrow replaces the old default.
- Plugins are slimmed to skills, prompts, themes, settings and sandboxed views; unsigned packages are off by default.
- Removed: Remote Control, inline code suggestions, Home weather, the comet overlay and the legacy line terminal.

**Fixes**

- A crash during a paused file change no longer locks undo for the project.
- A chat no longer refuses messages after an engine restart.
- Stopping the engine no longer waits 4.5 seconds when work is waiting for you.
- A tool call over the size or count limit continues or stops with a retryable error, instead of ending the turn silently.
- Compaction copes with small local models and measures what the next request will send.
- Pausing while a question waits clears "Input needed".
- Switching engines waits for a confirmed stop, and Unload frees a managed llama-server model.
- A damaged data file is kept and never treated as a fresh install; uninstall keeps workspace notes.
- Streamed answer text matches its settled rendering, and a new chat no longer scrolls to the previous chat's height.

### Highlights

- **Two chats side by side.** Split view provides a timeline and composer per
  pane, with pane-scoped selection, attachments and a shared side panel that
  identifies its owning chat.
- **Choose how much of a turn to show.** Answers, Thinking and Everything are
  saved per chat, with a global default. Answers groups consecutive tool runs;
  Thinking remains the default. The subagent monitor now lives in the artifact
  panel with a list and per-child details.
- **ChatGPT sign-in is a core connection.** Settings > Models owns sign-in and
  the Composer visibility switch. Jenny migrates the old plugin's enabled choice;
  the bundled ChatGPT plugin and its setup panel are removed. Jenny uses its own
  OAuth flow and encrypted desktop credential store.
- **Bring your own image models.** Native image generation uses stable-diffusion.cpp
  and the Image engine setup in Model Library. No model is bundled or downloaded
  for you. Generated images can appear inline with save, copy and open actions.
- **Settings and diagnostics are reorganized.** Shared setting rows acknowledge
  saved values and report save failures at the control. Diagnostics adds run-scoped
  issue and trace navigation, bounded records and clearer provider-call outcomes.
- **Lower retained resource use.** Workspace IDE scripts load on first use;
  resource-lifetime fixes bound retained history, document caches and plugin views,
  and improve cancellation and disposal across providers and tools.
- **Long tool-heavy turns stay responsive.** While a long turn streams, finished
  rows are no longer re-parsed, re-measured and re-drawn on every event. On a
  261-row turn the time the window was blocked fell by about half, with the same
  rendered result.

### Fixes

- **A crash during a paused file change no longer locks undo.** If the engine
  process died while a file change was paused and the engine then restarted
  without quitting Jenny, that change could stay marked in progress forever:
  it could not be undone, and undo for every other change in the project was
  refused. A restart inside the running app now recovers it the same way a
  fresh start of Jenny does.
- **A chat no longer refuses messages after an engine restart.** After such a
  restart the chat could answer every new message with "a turn is already
  running" until Jenny was restarted.
- **Stopping the engine is quicker when work is waiting for you.** A stop with
  work parked in "needs attention" no longer waits 4.5 seconds before finishing.
- **A tool call that goes over Jenny's size or count limit no longer ends the
  turn silently.** When a local model finishes such a call cleanly, the turn now
  continues from a checkpoint with a note naming the limit, or stops with a
  retryable error instead of presenting the model's preamble as the answer.
- **Compaction copes with small local models.** A summary that arrives without
  a closed `<summary>` block, with plain markdown headings or inside a code fence
  is accepted, and a reply with no summary at all is asked for once more before
  falling back to microcompaction.
- **Compact now measures what the next request will send.** It counts full tool
  output the way the meter and the next turn do, explains a single-exchange chat
  instead of saying "Nothing to compact.", and says how much of the context is
  fixed instructions and tools that compaction cannot shrink.
- **Pausing while a question waits clears "Input needed".** A question or approval
  withdrawn by a pause now disappears from the hosted view too; the re-offered
  one after Resume answers correctly.
- **Removed:** the never-enabled comet companion overlay and the legacy line
  terminal behind the ConPTY terminal. `JENNY_ENABLE_WORKSPACE_PTY_TERMINAL`,
  `JENNY_ENABLE_COMET_*` and thirteen other retired feature-flag names are
  still accepted and ignored.
- **Removed: inline code suggestions in the Workspace IDE.** The ghost-text
  completions, their status-bar toggle and completion-model menu, and the two
  Settings › Editor rows are gone; the editor itself is unchanged. A saved
  completion-model choice is dropped, and Ollama keeps one model loaded at a
  time again unless `OLLAMA_MAX_LOADED_MODELS` is set.
  `JENNY_ENABLE_WORKSPACE_INLINE_SUGGEST` is still accepted and ignored.
- **Removed: Remote Control.** The phone pairing feature, its Settings page,
  composer banner, relay and phone portal, and the bundled Remote Control plugin
  are gone; it was never enabled by default and may return later as a new design.
  On first start Jenny deletes any stored pairing record and uninstalls the
  bundled plugin if your profile has it. Chats are not affected, and the browser
  hosting mode is unchanged. `JENNY_ENABLE_REMOTE_CONTROL` is accepted and ignored.
- **Changed: unsigned plugins are off by default.** Jenny no longer installs or
  loads a plugin package that is not signed by a trusted publisher unless it is
  started with `JENNY_ENABLE_PLUGIN_DEVELOPER_PROFILE=1`. Two things to know if
  you used this: an unsigned plugin you already installed stays listed but stops
  loading until you set the variable, and a custom theme package is installed
  the same way, so it needs the variable too. Built-in themes are unaffected;
  ChatGPT sign-in is now a core feature.

- **Plugin packages retain declarative contributions and sandboxed views.** Skills, prompts, themes, settings schemas and
  sandboxed panel/artifact views remain. Executable hosts, plugin MCP, engine adapters,
  workflows, catalogs and managed-policy tiers are retired. Standalone MCP remains
  available. Old image-plugin chats open as read-only transcripts.

### Migration and qualification

- Shell configuration is schema 59; canonical sessions remain schema 22 and the
  shadow store remains schema 9. Sidecar memory is schema 8. The sidecar API is
  still `2026-08-17`.
- Windows remains unsigned. Linux packages remain experimental. The release is the
  first to attach an Apple Silicon DMG and zip; they are experimental and have not
  been installed or launched on a real Mac.
- The release gate (`python scripts/checks/run_ci.py`: policy, lint, type checks,
  12,969 sidecar tests, 2,224 Node test files and the packaged Windows smoke)
  passed on the release source. Not every change since 1.2.0 has had a manual
  real-app, live-model or installed-upgrade pass; the per-program records list
  what was and was not checked by hand.

### 1.3.0 download checksums

Published 2026-10-04 from public `6befb7d` (private `fe1b2cf21`): Windows installer,
experimental Linux AppImage and deb, and an experimental Apple Silicon DMG and zip.

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | db96103cef2e647f65dda8643c572d25dfd282b7c3959ed964f5b86a635b9c5d |
| dist/Jenny-Setup-x64.exe.blockmap | 8dae3b663835e43c848db36a633f71aa65b62117ebdb743c92148f66df1c0183 |
| dist/Jenny-amd64.deb | 35c31d5efd1435337b8a8ba3baaa2a288a30875531d0255a2e0ffa00859de8a7 |
| dist/Jenny-arm64.dmg | ae68e80d82298ecde044161418d95afc4b233b59a2a6497ec2cf0f945a03ccd4 |
| dist/Jenny-arm64.zip | 46dc649e7798fc766935f1bd7f7addedd7f391db086361324b976cb1a7c5a697 |
| dist/Jenny-x86_64.AppImage | cbbebe08141df4d0cc5463ddd6641ccf5e118a2da5b6ea0519bc52d43ce11a02 |
| dist/SHA256SUMS-linux.txt | e4f9e68070161377fcbf57005106b7c8186aa818aa91cc691ca33183b47e6b9e |
| dist/SHA256SUMS-mac.txt | ea0b68963c4215a97ba835e0d9a1d18ed560c4ee4bb3658d6eea1528b2ae2431 |
| dist/SHA256SUMS-windows.txt | 6d2520f9acdf8c25d7c24b95ae18e90cfc9f5e70f5178001ef45b89dd4694c3f |
| dist/latest-linux.yml | 869046dbedaa1dc2f6a8a9552f4b3ebaf5f19ab8ca53a48f5b9c17f1ea6a2fc6 |
| dist/latest-mac.yml | 6d6c0c68058b7a40237bc2e5e5157d621770aeadc7fc3bbdcd7a21fe1b63122c |
| dist/latest.yml | f35780f825ef1754896b35447e2f10f2db208093c849331fe8c8ebd8f3a2db47 |

## 1.2.0 - 2026-09-25

### Highlights

- **Open and edit PDF and DOCX files in the Workspace.** PDFs open in IDE tabs
  beside chat with pages, zoom, search, form filling, highlights, text notes and
  ink. DOCX files support text, bold/italic/underline, lists, table cells,
  embedded images and existing headers/footers. Parts the editor does not handle
  are preserved. Saves detect conflicts and replace the file atomically.
- **Projects you can manage.** Choosing a Workspace folder makes it a project and
  new chats default into it. Settings › Projects renames and deletes projects. One
  project menu (Explorer header, welcome page, composer) switches projects and
  moves a chat. The Chats panel filters by project.
- **Work that keeps going.** Every Send queues, and the composer shows the queue.
  Replies can be paused and resumed. A "Needs you" inbox collects approvals and
  questions. Home summarizes what Jenny did while you were away, and chat rows show
  each chat's last outcome. Refusals say why.
- **Local GGUF models.** Add a `.gguf` file to Settings › Models as a model card
  and pick a llama-server build per model. Vision projectors pair with their model.
  Bonsai 2 runs on the PrismML build.
- **Sturdier long turns.** A tool call cut off by the output limit now continues
  instead of failing. Long reasoning streams stay live and incremental. Compaction
  shows as it runs and stays in history. Local servers stream without bursts or
  false "stalled engine" warnings.
- **Better PDF reading by the model**, with numbered lines, page continuation and
  OCR for scanned pages. It needs the optional PDF add-on below.
- **Reminders and safety nets.** Reminders notify while Jenny runs, with Snooze.
  After 50 consecutive automatic approvals in a turn Jenny asks again (Settings;
  0 turns it off). An idle-guard pause waits up to four hours for you.
- **Smaller improvements.** Rendered chat tables copy as TSV. Timeline code is
  syntax-colored. The Tasks rail shows Jenny's checklist. The dock composer
  toolbar has a fixed two-row layout. The Model library now lives in Settings ›
  Models, and a new setting loads a model at startup.

### Optional PDF add-on (PyMuPDF, AGPL-3.0)

PDF reading by the model uses PyMuPDF, which is licensed AGPL-3.0. It is not
bundled. Installing it is an explicit opt-in from Settings › Tools › PDF reading
add-on, which shows the licence first and downloads a fingerprint-pinned wheel
from pypi.org. An offline computer can install the same wheel from a file.
Without the add-on, a PDF read fails with a **Set up PDF reading** link to that
setting. The Workspace PDF viewer and editor (pdf.js, Apache-2.0) work either way.

### Migration notes

- Shell configuration schema 53 → 55 (streak cap and related safety settings).
- Session store schema 20 → 22, and shadow store 8 → 9 (durable session runtime;
  failed-attempt reasoning kept for retries).
- Sidecar `API_VERSION` (`2026-08-17`) and diagnostics `SCHEMA_VERSION` (1) are
  unchanged.

### Known limits

Windows remains unsigned. Linux packages remain experimental and macOS is
source-only. Remote Control is off by default in 1.2.0 because the updated relay
is not deployed.

The 1.2.0 owner gate passed every row on 1.2.0 release candidates, including the
packaged Windows smoke, the installed upgrade from 1.1.1 and the GUI smoke suite.
Remote Control's row was waived because the relay is not deployed.

### 1.2.0 download checksums

Published 2026-09-25 from public `029e9f2` (private `da5410a2a`): Windows installer and
experimental Linux AppImage and deb. No macOS installer.

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | 35cc3fe32940d5f8a65badea1663e579dcca6a9f1416a28e3eebcd89b2fdae99 |
| dist/Jenny-Setup-x64.exe.blockmap | bde91be076f6b71b88db5e60202240b8a067a5e8b46a81666ee5be57a1e8f0b7 |
| dist/Jenny-amd64.deb | 3bad963a9365b6d9850a0c26dd7382a6356cdc2b2f7d858c9a444c2676036ab6 |
| dist/Jenny-x86_64.AppImage | 3dba3416e728ee079d6a53f472fef65c4e0a02babc5b4d454b5f372b2efc484c |
| dist/SHA256SUMS-linux.txt | f74b8b937abdb131bfd5ae8717b67e5dbddc59bbdb0a76d2043882006d2bf8c0 |
| dist/SHA256SUMS-windows.txt | f8edf267b7459dee1015e014c95339bf8daceea426388e0559cc61958c09662a |
| dist/latest-linux.yml | e6dac8c7c1320fc6002731d247b72cdaff3de32cd74150f244e2866c9a8bf694 |
| dist/latest.yml | 768220512484b76da9891b0d4d7cef155e9b37b5ccf3fa8f9a712ac7142a8dba |

## 1.1.1 - 2026-09-11

Small bug fixes.

Windows remains unsigned; Linux packages are experimental. No macOS installer.
Packaged Windows startup, tool probes, provenance and download hashes passed.
Installed upgrade/recovery and manual visual checks remain unqualified.

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | a61ec1f4d703d1c1bcea42c6dc6b52a8c53157cd54337c14e5b765291e8264d7 |
| dist/Jenny-Setup-x64.exe.blockmap | 9ec940ad3c4cd4ae533d767cfabb5fc5a4319eba9031d63ac24883bcd39bde6b |
| dist/Jenny-amd64.deb | 89218e44c416080b7070aa135725f305ebc394cf4c4fb2a8e5049c2880bcee67 |
| dist/Jenny-x86_64.AppImage | e7e4b4cfcdef87b4b6c8a90411d294d80dc5d60f550d750e2a97082b6c4db565 |
| dist/SHA256SUMS-linux.txt | 6d6cbf92d98595625f6bc82aa91b064d4b1d79b76ae1a0ed711f449f6f041866 |
| dist/SHA256SUMS-windows.txt | 53b6cdd624607b880b3f612afde01dc2b648821a8ac300d840d532e049548309 |
| dist/latest-linux.yml | bed5adce8502262add4dbcdd83a6ff656319e643d1334fb2b3421c71f1fa7217 |
| dist/latest.yml | 4bc6753119dc53750e2e0f705752fde79d36816c4d93da84d7355bd864a52ed8 |

## 1.1.0 - 2026-09-09

First feature update after 1.0.0. The
[1.1.0 release](https://github.com/SaltyPretz3l/jenny/releases/tag/v1.1.0)
provides the Windows installer and experimental Linux x64 AppImage/deb packages.
macOS remains source-only pending hardware qualification.

### Highlights

- **19 interface languages.** English, Spanish, French, German, Italian,
  Brazilian Portuguese, Dutch, Polish, Russian, Ukrainian, Turkish, Arabic,
  Hindi, Indonesian, Vietnamese, Japanese, Korean, Simplified Chinese and
  Traditional Chinese. First-run language selection follows the operating
  system; Settings > Appearance > Language overrides it. Arabic mirrors the
  shell while code, paths and terminal output stay left-to-right. Restart to
  apply a language/direction change. Missing translations fall back to English.
- **Optional 24-hour time.** Settings > Appearance > 24-hour time uses
  00:00–23:59 across the shell and in time context sent on subsequent model
  requests. Turning it off restores each surface's prior formatting defaults.
- **Conversation management.** Multiselect, bulk archive/restore and confirmed
  deletion with Undo; busy-session protection; distinct approval, plan-review
  and input-needed states across session lists, chips and tabs.
- **More useful chat results.** Calendar agendas and receipts survive reopening;
  artifact editing retains drafts and offers recovery after failed operations;
  tool results and turn metadata are clearer.
- **Visual preview feedback.** `preview_test` with screenshot enabled can send
  the generated page's pixels to the active vision-capable local model in the
  same turn. Text-only models receive a limitation; Jenny does not switch models.
  Successful image delivery is not itself proof of a completed visual review.
- **Clearer supervision.** A one-time acknowledgement explains that Jenny is
  software and that tool use should be supervised. Auto run asks once per
  session and shows an Auto indicator. The unattended guard defaults to
  10 minutes of system inactivity; Settings > Tools exposes its timeout and
  normal/strict/paranoid safety modes.
- **Explicit updates.** Settings > About & Updates checks published stable
  GitHub releases only when requested. Download and installation are explicit,
  with recovery actions and manual-install guidance where needed. No background
  update checks, automatic downloads or install-on-quit.

### Experimental platforms and command isolation

- **Linux x64:** AppImage and deb packaging with an Ubuntu 22.04/glibc 2.35
  floor, managed Python execution, verified Ollama installation and corrected
  child-process environments. AppImage sandbox status is visible; prefer deb
  on systems where AppImage cannot use the Chromium sandbox.
- **Docker browser setup:** guided localhost access to an authenticated,
  persistent browser host using an existing model server. Other devices require
  explicitly configured private HTTPS. No public hosted service or prebuilt
  image is promised.
- **Offline command workers:** hosted policy-2 foreground commands require
  one-off approval. The optional desktop Docker command sandbox defaults off
  and uses the current desktop tool policy. Commands use a disposable Linux
  workspace copy without network access; command-written files are discarded.
  Typed file tools are the durable write path. Terminal, background-service,
  Git/LSP, executable-plugin and third-party MCP parity is not provided.
- **macOS:** stronger native build/asset verification; experimental and dependent
  on successful native build and hardware qualification. The previous release
  did not contain Mac assets.

### Fixes and smaller improvements

- Mermaid diagrams render and re-theme correctly; the Workspace terminal loads
  through the AMD loader; edit results expand to their actual diff.
- Queued sends retain captured context; slash-command completion preserves
  arguments and waits for explicit send, with improved keyboard/IME handling.
- Streaming respects assistant/tool segment boundaries, preserves tool detail
  and handles scroll anchors and unread navigation more consistently.
- Session promotion preserves tabs and navigation; turn metadata avoids invented
  completion dates or model attribution.
- Artifact load/save/delete races, retry states, empty content and focus recovery
  are handled more consistently.
- Setup permission reads/saves report failure and allow retry; runtime health
  refreshes reliably; shutdown checks ownership before stopping model processes.
- Preview helpers load only when needed, keeping the sidecar startup import
  graph bounded; corrected CI fixtures exercise the intended transport and
  renderer behavior.
- Routine workspace retention no longer prematurely closes another live turn's
  mutation change set. Existing terminal records are not automatically reopened.
- New-session suggestion chips are removed. New `/insight` and `/po-review` skills
  support harness retrospectives and product review; existing skill guidance
  and prose-field spellcheck coverage are improved.
- Five seeded real-app replay clips and refreshed installation/support guides.
  The demo recordings are not live-model performance evidence.

### Migration notes and optional integrations

Shell config v52 added `uiLanguage`, `safetyMode` and `unattendedGuardMinutes`.
Schema v53 adds the optional `commandSandbox` setting; existing profiles default
off. `use24HourTime` is additive and defaults false. Canonical session schema
remains 20 and `API_VERSION` remains `2026-08-17`. Hosted API/config and worker
contracts have their own versions; follow the hosting migration instructions
instead of sharing a live desktop profile.

Preview screenshot storage is capped at four images per session and 32 per
workspace, each at most 2 MiB. At capacity, saving is refused while transient
model delivery continues. Jenny does not automatically delete screenshots.
Removing a saved capture frees a slot.

Remote-control core and official-package infrastructure are integrated, but the
current public source export excludes plugin packages and the relay/portal tree.
This is not a public Remote Control availability announcement. Optional ChatGPT
connector changes include Astra profile metadata; no bundled connector is promised.

### Qualification and known limits

Windows remains the supported desktop platform. The exact CI-built package
passed local packaged-app startup, sidecar initialize/trust and native-host
provenance checks using a temporary profile. Installed 1.0-to-1.1 upgrade,
interrupted-download/cache recovery, dirty-buffer/active-work cancellation,
existing-profile persistence and language/RTL visual acceptance were not rerun
in this publication task. Real-model visual-preview quality and native-speaker
translation review remain unqualified.

Docker Desktop localhost/browser and desktop-worker proof is recorded using
deterministic model fixtures; actual-model, packaged, native Linux/macOS,
backup/restore and optional private-HTTPS/mobile gates remain distinct.

The 18 translations are model-authored, not native-speaker certified; newer
updater copy can still fall back to English. The unattended guard retains the
exception for user-pre-granted calls; unanswered approval uses the existing
10-minute timeout. Setting the idle timeout to 0 disables the guard.
Strict mode removes web tools; paranoid requires approval for executable tools
apart from discovery.

Release uploads are restricted to drafts. The broken private attestation
workflow is retired; this does not establish replacement artifact attestation.
The signing, asset and qualification record below describes the shipped files.

### Release evidence — 2026-09-09

- **Source:** public `v1.1.0` at `e2bcc8ca247e756149bbfde3832fa0d2e980db5a`,
  merged in [PR #7](https://github.com/SaltyPretz3l/jenny/pull/7).
  The installer builds from this clean tag, including the final gate fixes.
- **Builder:** [public release run 34355928734](https://github.com/SaltyPretz3l/jenny/actions/runs/34355928734).
  Windows Server 2025 image `20260907.229.1`, Node 22.23.2, npm 10.9.8,
  Python 3.11.9, PyInstaller 6.19.0. Node dependencies use `npm ci`; Python
  build/runtime locks use hashes, the project installs without build isolation,
  and `pip check` passed. `SOURCE_DATE_EPOCH` was unset; no reproducibility claim.
- **Windows:** installer and product version 1.1.0; exact CI artifacts passed
  local `smoke_packaged_flow.py --existing-artifacts --composition dev` on
  Windows with a throwaway profile. Sidecar integrity, framed initialize,
  native hosts, packaged launch resolution and application exit all passed.
  The launcher selected `packaged-binary`, without a source-Python fallback.
  Managed CPython 3.13.14, resource manifests and wheel closure also passed
  the checker against the actual packaged resources.
- **Source freshness:** 1,714 bundled tracked files match the tag byte-for-byte;
  one README differs only in Windows line endings. The generated native-host
  provenance records the release commit and matches the actual binary.
- **Sidecar:** `resources/sidecar/manifest.json`; API `2026-08-17`, source commit
  as above, `git_dirty=false`, artifact `sidecar.exe`, SHA256
  `59fd945cf2ba6eae76f053b81ac7a3ee5028089e05893da58c6545fc20dca048`.
- **Signing:** unsigned Windows installer (`Get-AuthenticodeSignature`:
  `NotSigned`); SmartScreen warnings are expected. Notarization is not
  applicable to the shipped Windows/Linux assets. Artifact attestation is
  unavailable; hashes are integrity checks, not publisher signatures.
- **Linux:** experimental AppImage/deb build passed in Ubuntu 22.04 with the
  glibc 2.35 floor, managed-Python verification and unprivileged packaged-app
  smoke. Downloaded packages independently match tag/version, sizes, SHA512
  updater metadata and SHA256SUMS. Installed-format upgrades and bare-metal
  acceptance were not performed in this release task.
- **macOS:** no assets published. The experimental build failed during signing
  setup because an empty certificate setting resolved to the checkout directory.
  Native artifact verification and Apple Silicon install/launch remain blocked.
- **Source gates:** [portable CI](https://github.com/SaltyPretz3l/jenny/actions/runs/34355132419)
  and [hosted qualification](https://github.com/SaltyPretz3l/jenny/actions/runs/34355132403)
  passed on the merged PR head. Public `test:dist` passed 11 Node suites and
  78 Python tests. Real Docker setup, persistence, browser, cancellation and
  offline-command recovery passed locally and in Linux CI using model fixtures.
- **Manual matrix/failure drills:** owner-recorded full-gate and packaged-Windows
  evidence from the integrated source was reused. This task did not rerun the
  full manual matrix, real-model quality checks or installed-user upgrade and
  failure drills. Focused release contract tests and the actual packaged smoke
  passed; the missing manual coverage remains explicit above.
- **SBOM/resources:** `dist/sidecar-sbom.json` and the packaged
  `resources/python-embed/python-embed-manifest.json` and
  `resources/python-runtime-wheels/wheelhouse-manifest.json` are retained in
  the release run's `jenny-installer-windows-latest` CI artifact. Its sidecar
  manifest records all lock and managed-runtime source fingerprints.
- **Dependency audit:** the integrated Node lock reports four advisories:
  `@humanfs/node` (moderate), `@xmldom/xmldom`, `fast-uri` and `js-yaml` (high).
  Dependency updates are separate follow-up work. A fresh Python advisory sweep
  was deferred; hash-locked installation and `pip check` are not an advisory scan.
- **Release decision:** publish the verified Windows installer and experimental
  Linux assets after all build/upload jobs finish, under the owner's explicit
  1.1.0 publication authorization. Updates and installation remain user initiated.
  Preserve profiles on reinstall; export data before any manual downgrade and
  verify schema compatibility. Fix a shipped defect with a higher version;
  never replace the published tag or installer bytes.

### 1.1.0 download checksums

| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | 195ef481bc0ef360fc5f2b676bbfbfff46a25929a9602d38040e4aea71b6b607 |
| dist/Jenny-Setup-x64.exe.blockmap | 9366239838079b47dcef5c42bb21841d2f03800376f9c230f95cb4a81b5d4fec |
| dist/Jenny-amd64.deb | b40c5ca6d1625d167bd9cc07c3fa74d917bfeae67d02bf7014e1b81e320a54e5 |
| dist/Jenny-x86_64.AppImage | b2ea78c9d17affa330d460afff6984f1854b7a9148d129f17eb0e5a8cc701130 |
| dist/SHA256SUMS-linux.txt | d60fc92e938193b3bc728aad2b8b065a5b99cba59f47d817ec02bc6688b808b0 |
| dist/SHA256SUMS-windows.txt | 931f5fbdf0f84ecdc87f28afc8aecc3fce8029d3c8e715bd25aed206e01cc3ee |
| dist/latest-linux.yml | d05e9dc4ebeaaa5677caef0c3f49a74cf6a1ecd8b3549074b5028fd333025fdc |
| dist/latest.yml | f7f81c08160da1387e836e374c5b48ef3065e531c3577e6fda279d9cae2176ee |

## 1.0.0 - 2026-09-06

Jenny 1.0 — the first stable release, and the first release published from
the public repository (`github.com/SaltyPretz3l/jenny`).

### Highlights

- **Local models, properly driven.** A managed `llama-server` engine ships
  alongside Ollama, with per-model engine choice, speculative decoding (MTP)
  where the model supports it, and GGUF discovery that finds your models
  wherever they live — Ollama's own blob store, or folders you nominate.
  Models you already have are recognised without a catalog entry: Jenny
  estimates fit from the model's real size and parameter count and tells you
  what will fit in your VRAM before you load it.
- **A real model library.** Settings gained a grouped model library with a
  per-model tuning drawer: context length, engine, acceleration, and the
  sampler knobs that matter, with a Use button that actually activates the
  model. Tuning fails closed rather than silently ignoring a value it cannot
  apply.
- **Images in chat.** Attach or paste an image and Jenny sends it as a real
  vision turn — on Ollama, on the ChatGPT subscription connector, and on the
  managed `llama-server` with an auto-attached mmproj projector. The composer
  tells you up front when the loaded model cannot see, instead of failing at
  send time.
- **Extensible: skills, plugins, themes, and MCP.** Skills are invocable with
  `/` autocomplete and attach to a single turn as a composer chip; each one can
  be disabled individually. The Plugins & Extensions surface was rebuilt around
  installing a plugin — a file picker and a drop zone — including a
  developer-unsigned path for plugins you are building yourself, clearly
  labelled as such. Privileged plugin kinds are still refused without a
  signature.
- **Reasoning you can actually read.** Thinking streams verbatim: whitespace and
  paragraph breaks survive, numbers are no longer corrupted mid-token, and a
  model that writes HTML inside its reasoning no longer freezes the panel. Long
  reasoning is bounded by a budget that scales with the context window and
  continues across checkpoints rather than stopping silently.
- **Longer conversations.** Mid-turn compaction summarises earlier context
  instead of failing when a turn outgrows the window, with persisted snapshots
  so a reload keeps the thread. The composer's context meter reports usage from
  the sidecar's own numerator rather than an estimate.
- **Plan mode v2.** Plans are first-class documents: an editable pending plan
  card, approval that survives a restart, plan-artifact writes, and a plan
  section in the task list. Approved plans expire rather than lingering.
- **A leaner, sharper tool surface.** The model-facing tool set was
  consolidated from 62 tools to 47 — inspection folded into `read_file`, the
  `lsp_*` family merged into one actioned `lsp` tool, the browser tools
  retired, and `apply_patch` replaced by atomic `edit_file` edits. A durable
  operation ledger makes side-effecting tools idempotent across retries, and a
  new `preview_test` tool renders workspace HTML.
- **Workspace and editor.** The explorer gained multi-select, keyboard parity,
  drag-to-move, cut/copy/paste/duplicate, sort, rename-on-blur, Open in
  Terminal, external OS drop-import, and undo toasts. Every IDE write fails
  closed, and the editor tells the truth about why something could not open.
- **First run, rebuilt.** The linear setup wizard is gone, replaced by a
  checklist hub with its own engine-gate scenes and the model library as the
  model step. Setup counts model routes by provenance, so a cloud engine can
  no longer mask the local models you have installed.
- **Interface polish throughout.** Health moved into the titlebar; the chat
  timeline gained code-block chrome, divider anchoring, a tool-activity row,
  animated reasoning collapse and token fade; previews fill their frame; and
  sandboxed HTML preview renders on all three preview surfaces.
- **Local-first and verifiable.** No accounts, no telemetry (crash reporting is
  opt-in and off by default), per-release SHA-256 asset manifests, and
  `npm run test:dist` plus the full policy suite green on the exact source tree
  that ships.
- **One-click Windows installer** with a guided first run: hardware scan,
  SHA-256-verified Ollama install, hardware-aware model recommendation and
  pull, workspace and personality setup. Downloads stay at the permanent URL
  `releases/latest/download/Jenny-Setup-x64.exe`.
- **Plugin platform in core, no bundled plugins** — the plugin host ships;
  first-party plugins are distributed separately once they clear their own
  release gates. The packaged app carries no plugin bundles and no
  restricted-host/full-host supervisor binaries (nothing consumes them
  without plugins).
- **Best-effort macOS build pipeline (experimental)** — the 1.0.0 macOS
  build failed and no dmg or zip was published. The pipeline targeted unsigned,
  untested arm64 artifacts; auto-update stayed disabled on macOS. Because the app is unsigned, Gatekeeper blocks the first launch:
  approve it under **System Settings -> Privacy & Security -> Open Anyway**
  (on older macOS versions, right-click the app -> **Open** also works).
  The macOS build has not been exercised on real hardware, and the sandboxed
  Python tool (`python_execute`) is Windows-only for now.

### Also in 1.0.0 (landed after the 2 September cut)

- **The app is called Jenny.** The product name *Jenny Shell* is retired:
  the executable is `Jenny.exe` (`Jenny.app` on macOS), and the desktop
  shortcut, Start menu entry, and Installed-apps entry all read *Jenny*. A
  leftover *Jenny Shell* desktop shortcut from an earlier install is removed
  on first launch. The application id is unchanged, so installing over
  0.9.0 replaces it in place.
- **Tasks rail.** A Tasks panel is the third chat-rail mode. The model keeps
  a per-session task board through the `task_board` tool, add rows carry a
  spawn chip that opens the task in its own session, and sessions spawned
  that way record the task they came from.
- **Approvals you can read.** The approval card is built around what will
  actually happen and names the specific reason a tool needs approval.
  *Always allow* is scoped to the tool **and** the path it named; every
  saved decision is listed under **Settings > Tools > Approval rules** with a
  Remove action. Destructive shell commands ask for approval even under
  Auto-run, and a dedicated `move_file` tool replaces shell moves and
  renames.
- **Session lockdown and workspace recovery.** A session can be locked down
  offline for the rest of its life. Workspace mutations made by tools are
  journaled, so a change set can be restored or undone, with bounded
  retention.
- **Resume after a budget stop.** When a turn stops on the tool or iteration
  budget, a persisted Resume button continues it instead of leaving a dead
  end.
- **Composer and shell polish.** A themed model picker in the composer, native
  spellcheck with right-click corrections on prose fields, and a tooltip on
  every control.
- **Gemma 4 on the managed `llama-server`.** Thinking rows render, the
  context window is editable per model (with a restart confirmation), and the
  MTP drafter is used where the model supports it.
- **`python_execute` bootstrap reliability.** The runtime bootstrap is bounded
  in wall-clock time, failures are diagnosable and converge instead of
  repeating, and executed code runs in the workspace and says so.
- **Faster startup, faster IDE.** The painted shell is revealed earlier and
  background refreshes are deferred; Quick Open, the diff gutter, and
  gitignore-aware enumeration and search were reworked for large trees.
  Long thinking turns render without the panel growing unbounded.
- **Sidecar responsiveness.** Blocking sidecar RPCs moved off the
  single-threaded dispatch loop, so changing Model Library settings during a
  long generation no longer stalls every other request for minutes.
- **Plugin authoring.** `npm run plugin:validate -- <folder-or-archive>`
  checks a plugin or theme against the same admission rules the installer
  applies.
- **Verification (opt-in, default off).** A `verify` tool that runs your
  saved Test Runner configurations and a turn-finalization verification gate
  ship behind `JENNY_ENABLE_TOOLS_VERIFY=1` and
  `JENNY_ENABLE_VERIFICATION_GATE=1`; the Workspace IDE Test Runner itself is
  on by default.

### Uninstall, archive, and recovery

- Settings now exposes a Data & removal surface for portable archive creation,
  fresh-profile restore, and the dedicated outcome-first uninstall assistant.
- Encrypted archive v1 is the default and is fully authenticated/read-back
  verified before cleanup can begin; explicit plain archives carry a privacy
  warning. Restore stages atomically and retains rollback state through the
  next successful boot.
- Windows NSIS, the macOS DMG helper, and clone wrappers share one allowlisted
  lifecycle policy. App-only and silent removal preserve data; permanent
  removal requires explicit confirmation and never deletes shared models or
  ordinary project files.

### Contract changes

- `API_VERSION` moved from `2026-07-15` (v0.9.0) to `2026-08-17`. The
  Electron shell and packaged sidecar move in lockstep inside one release, so
  no user-facing migration is required. Session store `SCHEMA_VERSION`
  handling is covered by the release-compat fixture corpus
  (`tests/release-compat/`), and `EXPECTED_APP_VERSION` advances with this
  release.
- Adds the renderer-facing `dataLifecycle.*` IPC/preload surface, the narrow
  uninstall preload/exit-code contract, and immutable archive schema v1. No
  sidecar JSON-RPC methods, turn-event kinds, or Electron session-schema
  migration are added.
- The web tools' public-address check is stricter. IPv6 tunnel forms (6to4,
  Teredo, ISATAP) are now also rejected when the IPv4 address they embed is non-public,
  and the NAT64 well-known prefix `64:ff9b::/96` plus the CGNAT shared
  address space `100.64.0.0/10` are rejected explicitly. **Behavior change:**
  destinations in `100.64.0.0/10` — notably tailnet and carrier-grade-NAT hosts
  — were previously fetchable by default and are now blocked. Set
  `tools_web_allow_private_addresses` to `true` to opt back in. The setting is
  honored by the fetch and search paths and by the MCP `sse` transport URL and
  OAuth `token_url`, so a self-hosted MCP server on a LAN, tailnet, or CGNAT
  address stays reachable under the same single opt-in. It relaxes only the
  address-class check — DNS pinning, the redirect refusal, and the
  no-credentials-in-URL rule apply either way.

- Since the 2 September cut: new built-in tools `task_board` (default on),
  `move_file` (default on), and `verify` (default off); a workspace-recovery
  IPC surface backed by `config/workspace-mutation-journal-v1.schema.json`;
  and a `linked_task_id` field on task-derived sessions. `API_VERSION`
  (`2026-08-17`), the shell `CONFIG_VERSION`, and the session-store
  `STORE_SCHEMA_VERSION` did not move, so no migration accompanies these.

### Upgrading from 0.9.0

- The update feed moved with the repository: 0.9.0 installs point at the
  retired private distribution repo and **will not auto-update to 1.0.0**.
  Download the new installer once from the releases page; your data and
  chats are preserved in place (`%APPDATA%\jenny`). Auto-update resumes from
  1.0.0 onward.
- 0.9.1 was an internal version and never published; its changes ship here.

### Release audit

- `npm audit --omit=dev` and the full `npm audit` report zero advisories.
  DOMPurify was updated to 3.4.12 for `GHSA-c2j3-45gr-mqc4`; the existing
  brace-expansion overrides now select 1.1.16/2.1.2 for
  `GHSA-3jxr-9vmj-r5cp`. No `npm audit fix` or new override was used.

### Historical 1.0.0 asset hashes
| File | SHA256 |
| --- | --- |
| dist/Jenny-Setup-x64.exe | 308f288dc9b2e5ae690d6858f7b38fac8ba328b814c1f9685bffa3b2fe576582 |
| dist/Jenny-Setup-x64.exe.blockmap | 06426fdd76dafc10aa68ac5b188799b90136a85efe34680bca7033280c975e97 |
| dist/latest.yml | 479ac264661f9973e3d00ab5a6512238cf714060c15ad561488aa396d3f0deb2 |


## 0.9.0 - Released 2026-07-22

> **Published 2026-07-22** as the first public installer:
> [jenny-dist v0.9.0](https://github.com/SaltyPretz3l/jenny-dist/releases/tag/v0.9.0),
> Windows x64 only, unsigned, built locally from the jenny-dist clone at
> `260d4973` (GitHub Actions blocked on account billing; GitHub Releases
> hosting is unaffected). Renumbered from the unreleased 0.3.0 section (owner
> call: the version should reflect actual maturity). Supersedes the unreleased
> 0.2.0 section below; the Release Evidence fields and SHA256 manifest block at
> the bottom of this file record this candidate.

### Highlights

- Streaming-chat correctness wave: canonical live-segment positioning, no
  earlier-segment blanking, retried turns keyed by their answering stream,
  terminal-error cards render and settle the deck, plan-drift no longer
  preempts approved turns.
- Tool-loop UX: live `run_command` stdout/stderr streamed into the running
  tool card, background-job chips with completion toast and kill, per-tool
  elapsed timers, approval cards quote the exact command, clickable file
  paths in the chat timeline, and Stop kills the in-flight subprocess tree.
- ChatGPT subscription connector (engine, auth service, and setup card) and a
  `load_skill` builtin so advertised skills are loadable.
- The Artifacts studio view is removed; the split review panel is the sole
  artifact surface.
- Performance: sidecar cold start 1118ms -> 683ms via deferred flag-gated tool
  imports, turn-event journal appends no longer deep-clone the turn, and a
  lookup-only session-store view on the tool-call hot path.
- Hardening: JCA 2026-07-20 audit remediation, workspace-root guards
  (including rejecting Jenny's own `.jenny` state dir), Windows
  `run_command` quoted-executable fixes, and case-insensitive workspace
  search anchoring.

### Contract changes

- Session store `schema_version` bumped 15 -> 16: Electron-owned manual
  compaction snapshots (`compaction_snapshot`). The release-compat corpus
  gained `userdata-v16-current`; legacy fixtures v3-v15 still migrate
  cleanly.

## 0.2.0 - Unreleased

> **Not yet released (as of 2026-07-14).** The Release Evidence fields below are a fill-in template, and the empty SHA256 manifest block at the bottom is populated at tag time by the release pipeline.

### Release Foundations

- Added CI and policy gates for the GitHub-ready source stage.
- Added a curated, deterministic `test:dist` verification lane for the generated
  distribution while excluding owner-only GUI, live-provider, and load tests.
- Added the packaged-update service contract, renderer update dialog shell, and release-version policy checks.
- Added release provenance, rollback, packaged-smoke evidence, failure-drill evidence, and SBOM/dependency-audit planning for the P2 Release Trust Baseline.

### Contract changes

- Bumped the lockstep sidecar API to `2026-07-15` and added correlated,
  bounded `runtime.progress` notifications for model acquisition and loading.
  Backend status now additively exposes sidecar and model lifecycle state.
- The prior `2026-07-12` contraction removed the dormant raw
  `chat.get_active_turn_state` JSON-RPC method. The renderer-facing
  `chat.getActiveTurnState` IPC contract remains available and now reads
  Electron-owned persisted `active_turn` state guarded by the live stream-controller
  registry.

### Local model cold-start

- Replaced the fixed initialization race with a single-flight coordinator that
  uses a 15-second inactivity watchdog refreshed only by validated forward
  progress and a 615-second absolute ceiling.
- Added bounded streaming Ollama acquisition, installed-model bypass, and
  explicit `sidecar_spawned`, acquiring, loading, ready, and unavailable UI
  states. Pull failure keeps the shell usable and blocks chat until Retry or a
  model change succeeds; cancellation and shutdown retain bounded cleanup.

### Sidecar hardening

- Removed dormant planner/verifier, parallel-tool, and Python active-turn ownership
  surfaces while preserving request-scoped plan mode and the Electron-facing active-turn API.
- Made container publication transactional and request state isolated; corrupt or
  future memory stores now degrade to a coded unavailable state without modifying bytes.
- Preserved complete semantic tool rounds under compaction and bounded workspace,
  skill, repository, provider-call, vision, HTTP, framing, subprocess-output, and
  diagnostics inputs before accumulation or persistence.
- Propagated one cancellation/deadline lineage through providers, retries, fallback,
  approvals, tools, checkpoints, and sub-agents; fallback engines and owned process
  groups now close deterministically.
- Added bounded auxiliary GPU profiling, child/tree cleanup, provider/MCP/LSP transport
  limits, and redaction before shell, monitor, and background output persistence.
- Reached a zero-warning `ruff check sidecar` source baseline without blanket
  suppressions. The reproducible CPython 3.13.14 bundle is implemented; its packaged,
  clean-profile, network-disabled smoke remains an owner-run release gate.

### Release Evidence

Fill these fields before publishing a release candidate. Use `not run`, `blocked`,
or `not applicable` rather than leaving an evidence row ambiguous.

```text
Release evidence date: 2026-07-22
Release commit/tag: jenny-dist v0.9.0 at 260d49731c2cad159e73e5f758868fd102f020eb (source main 418459db)
GitHub Actions run or local builder: local builder (owner dev box, <dist-checkout> clone) - Actions blocked on account billing; assets uploaded via gh release create
Builder OS / Node / npm / Python: Windows 11 Home 10.0.26200 / v24.16.0 / 11.13.0 / 3.11.7 (clean hash-locked venv, pip check clean)
SOURCE_DATE_EPOCH: 1735689600
Sidecar manifest path: resources/sidecar/manifest.json (built from build/sidecar/manifest.json)
Sidecar manifest api_version / git_commit / git_dirty / sha256: 2026-07-15 / 260d49731c2cad159e73e5f758868fd102f020eb / false / e359a3582391f88fa9e1e3150e2e21e9e6f135f884a8057b473ab3b3bad03257
Signing state: unsigned-dev (no Authenticode; verifyUpdateCodeSignature false for the unsigned update channel per DISTRIBUTION.md; SmartScreen caveat documented)
Notarization state: not applicable (Windows-only release; macOS build deferred - needs a macOS runner)
Packaged smoke log: headless subset PASS 5/5 (artifact validation, --version probe, launch probe, sidecar initialize probe, signing status) - the packaged-app GUI leg of release:smoke remains owner-run
Manual matrix summary: not run (owner-run gate outstanding)
Failure-drill summary: fail-closed launch verified via packaged launch probe; boot-crash drill exercised for real by the Pillow optional-dep regression (caught by the initialize probe, fixed pre-publish)
SBOM/dependency audit: dist/sidecar-sbom.json emitted during pack:release; npm/Python advisory sweep deferred
Bundled asset provenance notes: CPython 3.13.14 embeddable bundle hash-verified against config/python-runtime-bundle-lock.json; wheel closure from requirements-python-runtime-lock.txt; no new third-party bundles
Rollback/reinstall decision: promote; rollback = delete the GitHub release + tag (no auto-update installs exist before this release); user data unaffected (session store schema v16 unchanged)
Known deviations: unsigned installers; Windows-only; published from a local builder instead of CI; owner GUI smoke + manual matrix pending
Release decision: promote (owner instruction to publish, 2026-07-22)
```
