# Versioning and Migration Policy

Last reviewed against source: 2026-12-16

Single-page operator doc for the versioned surfaces and credential-storage
posture between the Electron shell and the Python sidecar. The original THOTH Phase 5F and Round-2 K6/O4 evidence remains in
BACKEND_PROMPT_LIFECYCLE_REVIEW.md.
Live constants and schema registries below own the current values.

- [Application release version](#application-release-version)
- [API_VERSION handshake](#api_version-handshake)
- [Unified schema-version registry](#unified-schema-version-registry)
- [Credential storage policy](#credential-storage-policy)
- [Diagnostics schema version](#diagnostics-schema-version)
- [Memory store schema (SQLite)](#memory-store-schema-sqlite)
- [Electron session store schema (JSON)](#electron-session-store-schema-json)
- [Jenny data archive schema](#jenny-data-archive-schema)
- [Terminal repair store schema (JSON)](#terminal-repair-store-schema-json)
- [Shell config schema (JSON)](#shell-config-schema-json)
- [Usage history schema (JSON)](#usage-history-schema-json)
- [Personality workspace schema (JSON)](#personality-workspace-schema-json)
- [Tool config schema metadata](#tool-config-schema-metadata)
- [Session export format](#session-export-format)
- [Scheduled task store schema (JSON)](#scheduled-task-store-schema-json)
- [Runtime config schema](#runtime-config-schema)
- [Ollama catalog cache schema (JSON)](#ollama-catalog-cache-schema-json)
- [Plugin platform schemas (retired)](#plugin-platform-schemas-retired)
- [Standalone MCP configuration schema (JSON)](#standalone-mcp-configuration-schema-json)
- [File access rules schema (JSON)](#file-access-rules-schema-json)
- [Team schemas (JSON)](#team-schemas-json)
- [Desktop Remote Control schemas](#desktop-remote-control-schemas)
- [FileJsonStore corruption policy](#filejsonstore-corruption-policy)
- [Cache boundary marker (accepted risk)](#cache-boundary-marker-accepted-risk)

## Application release version

**Source of truth:** `package.json` and `pyproject.toml` share the same app
release version. Electron passes that value to the managed sidecar as
`clientVersion` during `initialize`; `cut_release.py` updates only app-version
sources and does not bump API or schema versions.

`cut_release.py` also *validates* `API_VERSION` (sidecar/protocol.py and
services/backend/sidecar-client.js) and the diagnostics `SCHEMA_VERSION`
(sidecar/runtime/diagnostics.py) against the previous `v*` release tag. If
either constant moved, the `RELEASE_NOTES.md` section for the new version must
mention the change explicitly: either reference the constant by name
(`API_VERSION`, `SCHEMA_VERSION`, `schema_version`) or add a
`### Contract changes` / `### Migration notes` subsection. The script refuses
to run otherwise. The same validator is reachable from
`scripts/checks/check_release_version_policy.py --strict`, which is what the
release-cut validation can use to reject undocumented contract changes.
The former private release-attestation workflow has been retired; its removal
does not establish a replacement attestation service.

Release-version policy is checked by:

```powershell
python scripts/checks/check_release_version_policy.py
```

The default (non-strict) policy requires `electron-updater` to remain a
runtime dependency, release scripts to stay explicit, SBOM metadata to read
the package version, and `RELEASE_NOTES.md` to carry a section for the current
app version. Pre-release dev iteration runs the default mode so contract
constants can move freely while features are still landing. Add `--strict` to
also enforce the contract-version validation. Run it against the frozen release
candidate before publication.

## API_VERSION handshake

**Source of truth:** `API_VERSION = "2026-10-15"` in
[sidecar/protocol.py](../../sidecar/protocol.py). The paired client constant
lives at [services/backend/sidecar-client.js](../../services/backend/sidecar-client.js).

**Lockstep shipping.** Jenny packages the Electron shell and the Python sidecar
together. There is no independent client/server release. Every packaged build
carries one matched pair; the handshake is a tripwire for mismatched processes
(for example, a dev running an old sidecar against a new shell), not a
negotiation between divergent release trains.

**Handshake shape.** Every JSON-RPC request carries `accept_version` in its
params ([services/backend/sidecar-client.js](../../services/backend/sidecar-client.js)).
The sidecar validates it via `validate_accept_version`
([sidecar/runtime/rpc.py:87-104](../../sidecar/runtime/rpc.py)). A mismatch
produces `CMP_PROTO_VERSION_MISMATCH` wrapped in a JSON-RPC
`INVALID_PARAMS_CODE` (`-32602`) response; the client surfaces this as a hard
startup failure.

**When to bump `API_VERSION`.** Any of:

- Add, remove, or rename a JSON-RPC method in
  [sidecar/protocol.py](../../sidecar/protocol.py).
- Change the request/response shape of an existing method (add required field,
  rename existing field, change a field's type).
- Add, remove, or change a notification method listed in
  `ALLOWED_NOTIFICATION_METHODS`
  ([sidecar/protocol.py:71-87](../../sidecar/protocol.py)).
- Change the payload shape of an existing notification method in a way that
  breaks the renderer's reducers.

**When NOT to bump.**

- Adding an optional field that older clients safely ignore (forward-compat
  additive changes). Document the field's default in the relevant runbook; do
  not rename it later.
- Internal refactors that don't change the wire surface (for example, splitting
  a handler into sub-modules).
- Tolerated extras in `parse_runtime_config` (see
  [Runtime config schema](#runtime-config-schema)). These log
  `ai.config.unknown_keys` at WARN but don't need a version bump.

**Compat window.** None. Mismatched versions fail closed. A user with a stale
sidecar must reinstall or reboot into the paired process.

**2026-07-15 acquisition progress.** `runtime.progress` was added as a
sidecar-to-Electron notification during `initialize`. Its snake-case payload is
correlated by `request_id` and reports the validated model lifecycle state,
engine/model identity, bounded status text, percent, and completed/total bytes.
Electron uses only forward stage/percent/byte movement to refresh the bounded
initialization inactivity watchdog.

**2026-07-12 contraction.** `chat.get_active_turn_state` was removed from the
sidecar JSON-RPC surface. Electron retains the renderer-facing
`chat.getActiveTurnState` IPC method, now projected from Electron-owned persisted
`active_turn` state plus the live `activeStreams` controller registry. Raw callers
of the retired sidecar method receive JSON-RPC `METHOD_NOT_FOUND`.

**Release checklist.**

1. Bump the constant in both files in the same commit:
   - [sidecar/protocol.py:13](../../sidecar/protocol.py) — `API_VERSION`.
   - [services/backend/sidecar-client.js:34](../../services/backend/sidecar-client.js) —
     `const API_VERSION`.
2. Verify there are only these two sites (grep protects the invariant):
   `rg -n "API_VERSION\s*=" sidecar/protocol.py services/backend/sidecar-client.js`.
3. Update the dated comment in
   [sidecar/protocol.py](../../sidecar/protocol.py) if the bump records a
   notable shape change.
4. Ship renderer + sidecar together in the same installer.

## Unified schema-version registry

**Source of truth:** Electron owns the combined status registry at
[services/backend/schema-version-registry.js](../../services/backend/schema-version-registry.js)
through `getAllSchemaVersions()`. Sidecar owns its runtime half at
[sidecar/runtime/schema_versions.py](../../sidecar/runtime/schema_versions.py)
through `get_all_schema_versions()`.

Registry rows are display-safe metadata:

```json
{
  "id": "electron.session_store",
  "surface": "Electron session store",
  "owner": "electron",
  "kind": "json_schema",
  "version": 30,
  "forward_policy": "migrate_forward_block_future_write",
  "source": "services/backend/electron-session-store.js"
}
```

### Current registered rows

| Registry ID | Owner | Version | Forward policy | Source |
|---|---|---|---|---|
| `app.version` | `electron` | `1.14.3` | `lockstep_release` | `package.json` |
| `protocol.api` | `electron-sidecar` | `"2026-10-15"` | `lockstep_api_version` | `services/backend/sidecar-client.js` |
| `electron.session_store` | `electron` | `32` | `migrate_forward_block_future_write` | `services/backend/electron-session-store.js` |
| `electron.session_turn_events` | `electron` | `4` | `migrate_forward_block_future_write` | `services/backend/electron-session-store.js` |
| `electron.shell_config` | `electron` | `63` | `migrate_forward_block_future_write` | `services/shell-config-state.js` (`CONFIG_VERSION` in `services/shell-config-migrations.js`) |
| `electron.session_export` | `electron` | `2` | `reject_future_format` | `services/backend/session-export-import.js` |
| `electron.turn_event_journal` | `electron` | `2` | `migrate_forward_preserve_future_block_write` | `services/backend/turn-event-journal.js` |
| `electron.terminal_repair_store` | `electron` | `1` | `preserve_future_block_write` | `services/backend/terminal-repair-store.js` |
| `electron.scheduled_tasks` | `electron` | `4` | `preserve_future_block_write` | `services/scheduler-service.js` |
| `electron.turn_diagnostics` | `electron` | `1` | `integer_schema_only` | `services/backend/turn-diagnostic-dump.js` |
| `electron.usage_history` | `electron` | `5` | `preserve_future_block_write` | `services/usage-history-service.js` |
| `electron.usage_rollup` | `electron` | `2` | `preserve_future_block_write` | `services/usage-rollup.js` |
| `electron.jenny_status` | `electron` | `4` | `additive_only` | `services/backend/jenny-status-composer.js` |
| `electron.mcp_servers` | `electron` | `2` | `migrate_legacy_preserve_future_block_write` | `services/mcp-config-store.js` |
| `electron.project_boards` | `electron` | `1` | `preserve_future_block_write` | `services/boards/board-store.js` (`BOARD_SCHEMA_VERSION` in `services/boards/board-ids.js`) |
| `sidecar.protocol_api` | `sidecar` | `"2026-10-15"` | `lockstep_api_version` | `sidecar/protocol.py` |
| `sidecar.diagnostics_log` | `sidecar` | `1` | `integer_schema_only` | `sidecar/runtime/diagnostics.py` |
| `sidecar.memory_store` | `sidecar` | `10` | `reject_future` | `sidecar/ai/memory/store_migrations.py` |
| `sidecar.embedding_index` | `sidecar` | `3` | `rewrite_metadata_on_upgrade` | `sidecar/ai/memory/embedding.py` |
| `sidecar.semantic_catalog` | `sidecar` | `4` | `reject_future_rebuild_corrupt_cache` | `sidecar/ai/semantic/store.py` |
| `sidecar.conversation_index` | `sidecar` | `1` | `reject_future_rebuild_corrupt_cache` | `sidecar/ai/conversations/store.py` |
| `sidecar.runtime_gap` | `sidecar` | `1` | `additive_notification_schema` | `sidecar/runtime/runtime_gap.py` |
| `sidecar.ollama_template_registry` | `sidecar` | `1` | `additive_registry_schema` | `sidecar/ai/engines/ollama_templates.py` |
| `sidecar.ollama_model_catalog_cache` | `sidecar` | `1` | `preserve_future_cache_schema` | `sidecar/ai/engines/ollama_catalog_cache.py` |

The sidecar publishes its rows as additive `schema_versions` on `initialize`
and `harness.inspect`. Electron normalizes those rows and exposes the combined
view as additive `BackendStatus.schemaVersions`; no new IPC or JSON-RPC method
is required.

When adding or bumping a versioned persisted store, export/import format,
diagnostic schema, notification schema, or lockstep API version, add or update
the corresponding registry row in the same change. Prefer importing the live
constant into the registry over duplicating literals; if the owning runtime
module has startup side effects, keep the constant in a tiny sibling module and
have both the runtime owner and registry import it. Each row must name the
forward policy so Phase 6 status surfaces and release-policy checks can tell
the difference between "migrate forward," "reject future," and "additive
metadata only" surfaces.

The recognized `forward_policy` tokens are:

- `lockstep_release` — version moves with app version (`app.version`).
- `lockstep_api_version` — version moves with the Electron↔sidecar API
  handshake.
- `migrate_forward_block_future_write` — older payloads migrate forward
  in place; readers reject future versions on write.
- `normalize_forward_block_future_write` — older payloads normalize to
  the current shape; future versions block writes but are preserved.
- `reject_future_format` — reader refuses to load a future schema
  outright.
- `normalize_current_schema` — payload always matches the current
  schema; older payloads normalize on load.
- `preserve_future_block_write` — preserves the future file on disk
  while blocking new writes (for forward-compat-aware stores).
- `integer_schema_only` — the version field must be an integer; rejects
  alphanumeric reservations.
- `additive_only` — the schema is a runtime payload envelope (never
  persisted) that is bumped only when a non-additive change ships;
  consumers MUST tolerate unknown fields on the same major version.
  Used for diagnostic facades like `electron.jenny_status`.

## Credential storage policy

**Source of truth:** Electron owns secret persistence through
[services/backend/secure-store.js](../../services/backend/secure-store.js),
backed by Electron `safeStorage` and the app user-data file
`secure-state.json`. Secrets are never stored in environment variables or
plaintext shell config. `secure-state.json` stores encrypted values only; any
legacy plaintext record is rejected and removed on read.

**Sentry DSN placement.** The telemetry DSN uses the SecureStore key
`sentry_dsn`. The encrypted record may carry display-safe audit metadata
(`secretType`, `updatedAt`, and a short SHA-256 fingerprint), and
`BackendStatus.credentialStore.audit.sentryDsn` may expose that metadata
without decrypting or returning the DSN value. The managed sidecar receives the
DSN through `initialize.secrets.telemetry_dsn` only when crash reporting consent
is enabled.

**Readiness contract.** `main.js` passes an `app.isReady()` predicate through
`BackendService` into `SecureStore`. `SecureStore.get()`, `set()`, and
`delete()` throw before Electron safeStorage readiness instead of attempting a
best-effort read/write or plaintext fallback. `BackendStatus.credentialStore`
exposes a display-safe status payload with `status`, `ready`, `source`,
`storageBackend`, `encryptionAvailable`, and recovery copy; it does not read or
fingerprint any secret.

**Failure posture.**

- `status: "not_ready"` means Electron startup has not completed. Treat this
  as a startup-order bug or transient startup state; retry after startup, or
  ask the user to restart Jenny if it persists.
- `status: "unavailable"` means Electron is ready but encrypted storage is not
  available. Writes fail closed. Do not silently store plaintext credentials.
- Deletes remain allowed after Electron readiness even when encryption is
  unavailable, so stale or invalid credential records can still be removed.
- Electron's Linux `basic_text` safeStorage backend is treated as unavailable
  because Electron documents it as unprotected fallback storage.
- Corrupt encrypted records are removed on read, preserving the existing
  fail-closed behavior for unusable secret material.

**Managed-local profile boundary.** The automatic managed-local profile is
non-secret runtime metadata with the fixed identity `usr_local`; it is never
written to `SecureStore` or another file. `auth.getState` uses an existing
encrypted named profile when one can be read, otherwise it returns the
automatic profile and keeps local chat available. Signing out of a named
profile returns to that automatic profile. Named-profile password records and
all actual credentials remain `SecureStore`-only and continue to fail closed
when protected storage is unavailable.

**Sensitive settings.** Sentry DSNs, MCP credentials, OAuth tokens, and future
API keys must either live in `SecureStore` or use a documented encrypted store
that reports the same readiness/status semantics. Shell config may keep
display-safe metadata such as consent, "configured", source labels,
fingerprints, or timestamps, but not the secret value.

**Portability note.** Windows remains the primary packaged-release target;
Linux ships experimental AppImage and `.deb` packages, and macOS remains
best-effort. Keyring limitations on Linux and macOS surface through
status/recovery metadata and the automatic local profile, never through a
plaintext credential fallback.

## Diagnostics schema version

**Source of truth:** diagnostics schema versions are integer literals. The
active sidecar logging schema is `SCHEMA_VERSION = 1` in
[sidecar/runtime/diagnostics.py](../../sidecar/runtime/diagnostics.py), and
diagnostic payloads use integer `schema_version` fields.

String schema versions are no longer valid for active diagnostics payloads.
Changing a diagnostics payload shape requires a migration note in release docs
and focused tests for the reader that consumes the changed payload.

The Electron-owned `jenny_status` facade is schema v4 in
[services/backend/jenny-status-composer.js](../../services/backend/jenny-status-composer.js).
Version 4 replaces the former optional `cost` facet with always-on `usage`
diagnostics. Its registry policy is `additive_only`; consumers tolerate unknown
fields within the same version, while non-additive facet changes require a bump.

## Memory store schema (SQLite)

**Source of truth:** `SCHEMA_VERSION = 10` in
[sidecar/ai/memory/store_migrations.py](../../sidecar/ai/memory/store_migrations.py).

The memory database is an SQLite file opened by
[sidecar/ai/memory/store.py](../../sidecar/ai/memory/store.py); `MemoryStore`
calls `run_migrations(connection)` on every open so migrations are idempotent
and safe to run on partially-upgraded databases.

**Current migration chain (v0 → v11).** `run_migrations()` advances every
required step during the same open and fails if a migration does not advance
`PRAGMA user_version`. The entire chain is one outer transaction; individual
steps may use savepoints, but no intermediate schema version commits. Failure
reports `preserved: true` only after rollback completes and the original
`user_version` is verified.

| From | To | Function | What changed |
|---|---|---|---|
| 0 (empty) | 3 | `_migrate_to_v3_from_empty` | Fresh install — creates v3 baseline directly. |
| 1 | 3 | `_migrate_v1_to_v3` | v1 → v3 fast-forward for early installs. |
| 2 | 3 | `_migrate_v2_to_v3` | v2 → v3 fast-forward. |
| 3 | 4 | `_migrate_v3_to_v4` | Added approved-memory provenance + family key columns. |
| 4 | 5 | `_migrate_v4_to_v5` | Added pending-memory candidate tracking table. |
| 5 | 6 | `_migrate_v5_to_v6` | Added bounded recall and retention indexes for raw exchanges, approved memories, extraction runs, and pending candidates. |
| 6 | 7 | `_migrate_v6_to_v7` | Rebuilds approved/pending rows with constraints and SHA-256 identities; adds extraction leases, digest-only suppressions, bounded quarantine, and FTS5 recall; purges legacy raw exchanges. |
| 7 | 8 | `migrate_v7_to_v8` ([store_project_migration.py](../../sidecar/ai/memory/store_project_migration.py)) | Atomic rebuild adding `project_id` isolation to every table, preserving AUTOINCREMENT high-waters. |
| 8 | 9 | `migrate_v8_to_v9` ([store_v9_migration.py](../../sidecar/ai/memory/store_v9_migration.py)) | Atomic rebuild for the memory lifecycle: `memories` gains `scope_session_id`, `origin`, `status`/`archived_at`, `revision`, `protected`, `always_on` and `source_message_ids` and loses `family_key`; kinds map to the closed v9 list; digests become text-only and rows that collapse to one digest keep the lowest id (the rest are quarantined `v9_duplicate_collapsed`); legacy kind+text suppressions are dropped and counted; `memory_extraction_runs` is dropped; adds `memory_operations`, `memory_reflection_cursor`, `memory_project_state` and `memory_session_markers`. |
| 9 | 10 | `migrate_v9_to_v10` ([store_v10_migration.py](../../sidecar/ai/memory/store_v10_migration.py)) | Additive, in one transaction: re-salts reflection-recap fingerprints (`recap_text_digest`, so a chat note and a recap with the same text no longer collide), then adds `memory_vectors` (one float32 embedding per active non-recap row: `memory_id` → `memories(id)` ON DELETE CASCADE, `content_fingerprint`, `model_key`, `dim`, `norm`, `blob`, `created_at`) and the triggers `memory_vectors_invalidate` (an edit of title/text/fingerprint or leaving `active` drops the vector) and `memory_vectors_delete`. Vectors are derived data rebuilt by `memory.embed_step`. |
| 10 | 11 | `migrate_v10_to_v11` ([store_v11_migration.py](../../sidecar/ai/memory/store_v11_migration.py)) | Additive, in one transaction: `specialist_memories` (a specialist's own notes, keyed by origin, specialist id, project and scope, with the definition digest, resource class and attempt that wrote each row) and `specialist_memory_vectors` with its two triggers. No existing table, row or trigger changes. |

A fresh database is created with the consolidated
`v11_schema_script()` DDL (the v10 script plus the v11 additions,
[store_v11_migration.py](../../sidecar/ai/memory/store_v11_migration.py))
— migration functions only run on upgrades from older `PRAGMA user_version`
values.

**Retention and capacity contract.** Active memories are user-owned and are
never age-, count-, or pressure-evicted; at most 10,000 active rows exist
(further adds are refused with `capacity`). Maintenance deletes only derived,
rebuildable or expired state in 500-row batches: stale pending candidates,
archived (forgotten) rows 30 days after `archived_at` (rows of an archived
project are kept until it is unarchived), operation-ledger rows past their
24-hour retry window (stubbed, then deleted a day later), and session-purge
markers beyond the newest 10,000. Capacity is measured across the main database, WAL, and SHM.
If derived cleanup cannot bring physical storage under the limit, existing
approved rows remain intact and new or growing writes fail with
`CMP-MEM-0007`; delete, doctor, and cleanup operations remain available. Heavy
checkpoint/compaction work is not performed by request-time recall.

**Recall and malformed-row contract.** FTS5 searches title, lesson, and excerpt
across the 10,000-row bound. Hosts without FTS5 use a deterministic bounded
full-table fallback. Individual malformed rows are removed from active tables,
represented in bounded metadata-only quarantine records, and reported through
`memory.status`; no lesson, prompt, fingerprint, or path appears in status.

**Template for a v12 migration.** Bump `SCHEMA_VERSION`, add a complete
`v12_schema_script()` for fresh installs in its own module (`store_migrations.py`
is at the line cap and may only shrink), add one explicitly transactional
`migrate_v11_to_v12()` step, register it in the ordered migration map, and add
fresh-v12, v11→v12, future-version refusal, schema-parity, and fault-after-each-
stage tests. Every schema bump must add the immediate predecessor fixture
(`tests/release-compat/fixtures/memory-v11/`; v11 added `memory-v10/`).

**Invariants.**

- Migrations MUST be re-runnable. `run_migrations` is called on every
  `MemoryStore.__init__`.
- Migrations MUST NOT delete approved user-authored memory. Derived raw exchange
  and embedding caches may be purged only when the migration explicitly states it.
- `SCHEMA_VERSION` MUST match the latest DDL script. A DDL change without a
  version bump is a silent regression.
- SQLite mutators MUST use the central transaction owner; body, commit, and
  cleanup failures roll back before the next operation.
- Unknown/higher `user_version` remains untouched and raises
  `MemoryStoreError(CMP_MEMORY_SCHEMA_MIGRATION)`.

## Electron session store schema (JSON)

**Source of truth:** `STORE_SCHEMA_VERSION = 30` in
[services/backend/session-store-migrations.js](../../services/backend/session-store-migrations.js).

The informal combined shape below describes normalized in-memory session data,
not one physical monolithic file. The current session store is a split layout under `{userData}/sessions/`:
`_index.json` carries the schema and session summaries, and each session lives in
`<session_id>.json` plus an append-only journal (see
[On-disk shape: base plus journal](#on-disk-shape-base-plus-journal-schema-23)).
Older monolithic `{userData}/sessions.json` payloads are
still accepted by the migration path. Migrations run on every load via
`migrateStorePayload` -> `normalizeStorePayload`.

### Canonical shape (informal schema)

```jsonc
{
  "schema_version": 30,           // integer; always equals STORE_SCHEMA_VERSION on write
  "sessions": {
    "<session_id>": {
      "id": "<session_id>",
      "title": "...",
      "created_at": "2026-04-20T12:34:56Z",
      "updated_at": "2026-04-20T12:34:56Z",
      "last_model_used": "qwen3:32b",
      "session_incarnation": "<durable incarnation id>",
      "turn_generation": 0,
      "messages": [
        {
          "id": "<turn_id>",
          "role": "user" | "assistant" | "system",
          "content": "...",
          "status": "completed" | "denied" | "cancelled" | "preempted" | "timeout" | "runtime_error" | "question_batch",
          "model": "...",
          "message_reactions": {
            "thumbs_up": { "selected": true, "updated_at": "2026-05-12T12:34:56Z" },
            "saved": { "selected": true, "updated_at": "" },
            "note": { "selected": true, "updated_at": "" }
          }
          // normalized by normalizeMessageFields in message-normalization.js
        }
      ],
      "linked_session_ids": ["<id>", ...],  // deduped, self-excluded
      "active_turn": null | { /* snapshot from managed runtime */ },
      "pending_approval": null | { /* tool-approval state */ },
      // schema 25 chat-workspace coordination fields (see below)
      "spawned_from": null,
      "coordination_revision": 0,
      "coordination_receipts": [],
      "chat_proposals": { "schema_version": 1, "records": [], "launch_grants": [] },
      "session_mail": { "schema_version": 1, "next_receive_sequence": 1, "inbox": [], "discarded": [], "outbox": [],
                        "authorizations": [], "report_reservations": [], "admission_snapshots": [], "reporting_enabled": false },
      "workspace_view": { "schema_version": 1, "rail_visible": null, "disclosures": {}, "children_expanded": null }
      // ...any additional normalized session fields
    }
  }
}
```

### Unknown-field policy

`normalizeSession`
([message-normalization.js](../../services/backend/message-normalization.js))
**drops** top-level session fields that aren't in the normalization allowlist.
This is deliberate forward-compat tolerance: an old renderer reading a newer
payload won't crash on extras, and a newer renderer writing to an older store
won't accidentally persist half-normalized state. Session import and archive
restore also strip top-level message keys outside the import allowlist
([session-import-message-bounds.js](../../services/backend/session-import-message-bounds.js))
before normalization, since message normalization otherwise carries unknown keys
through. They reject (`format_mismatch`, naming the field path and limit) a message
with any string over 65,536 characters, or over 2,000,000 characters for `content`,
`tool_result.output_text` and the transcript text that mirrors them; exported
attachment bytes are bounded by the asset-store limits instead.

Top-level store fields (`schema_version`, `sessions`) follow the same rule:
`normalizeStorePayload` only re-serializes known fields. Unknown top-level
fields are dropped on the next write.

### Migration chain (v1 -> v30)

| From | To | Repair function | What changed |
|---|---|---|---|
| < 3 | 3 | (inline `linked_session_ids` normalization) | Dedupe + self-exclude linked session ids. |
| < 4 | 4 | `repairSessionForV4` | Dedupe duplicate message ids, settle stale pending-approval tool calls, and refresh message counts/previews. |
| < 5 | 5 | `repairSessionForV5` | Normalize the persisted `active_turn` reconnect snapshot. |
| < 6 | 6 | `repairSessionForV6` | Convert legacy assistant `status: "error"` rows to canonical terminal statuses and subcodes. |
| < 7 | 7 | `repairSessionForV7` | Re-run message normalization with `last_model_used` as the fallback model. |
| 7 | 8 | (inline migration chain bump) | Reserved compatibility step for the turn-event storage rollout; no standalone repair helper is required. |
| 8 | 9 | `repairSessionForV9` | Project canonical `target_message_id` while preserving legacy `action_target_message_id` for older payloads. |
| 9 | 10 | (split-layout migration) | Move storage from monolithic `sessions.json` to split `_index.json` plus per-session files. |
| 10 | 11 | `repairSessionForV11` | Normalize additive `branch_origin` lineage metadata for message branching. |
| 11 | 12 | `repairSessionForV12` | Normalize additive marker-only `message_reactions` on persisted messages. |
| 12 | 13 | `repairSessionForV13` | Normalize first-class diagnostic-session metadata used by frontier diagnostics. |
| 13 | 14 | `repairSessionForV14` | Compact legacy per-delta `reasoning_phase` turn events into one bounded event per phase. |
| 14 | 15 | `repairSessionForV15` | Add normalized durable `session_incarnation` and non-negative `turn_generation` lifecycle fences. |
| 15 | 16 | `repairSessionForV16` | Add bounded manual-compaction snapshot state. |
| 16 | 17 | `repairSessionForV17` | Introduce the historical core image-session shape. |
| 17 | 18 | `repairSessionForV18` | Convert image sessions to generic plugin sessions/provider bindings while retaining readable history. |
| 18 | 19 | `repairSessionForV19` | Retire research context and normalize origin-aware compaction snapshot v2. |
| 19 | 20 | `repairSessionForV20` | Add bounded per-session tool-category overrides. |
| 20 | 21 | `repairSessionForV21` | Add durable project attribution and canonical runtime continuations; legacy chats belong to General. |
| 21 | 22 | `repairSessionForV22` | Normalize bounded failure-retry reasoning snapshots. |
| 22 | 23 | identity | Chat files move to a base plus append-only journal; record unchanged. |
| 23 | 24 | `repairSessionForV24` | Add the bounded per-chat `suggested_changes` record (Propose mode, row 35); older chats get an empty record. |
| 24 | 25 | `repairSessionForV25` | Add the six chat-workspace coordination fields with inert defaults (`spawned_from` null, `coordination_revision` 0, `coordination_receipts` empty, `chat_proposals`, `session_mail`, `workspace_view`); every existing field is preserved. |
| 25 | 26 | `repairSessionForV26` | Add `session_role` (`'primary'` on the profile's single Jenny chat, else `null`); prevents older builds from dropping the field and demoting the chat. |
| 26 | 27 | `repairSessionForV27` ([message-author.js](../../services/backend/message-author.js)) | Add the team user-message `author` field. |
| 27 | 28 | `repairSessionForV28` ([session-allowed-nodes.js](../../services/backend/session-allowed-nodes.js)) | Add the team `allowed_nodes` list. |
| 28 | 29 | `repairSessionForV29` ([board-turn-stamp.js](../../services/boards/board-turn-stamp.js)) | Add the user-message `board_id` (the board a turn was sent from). |
| 29 | 30 | `repairSessionForV30` ([team-message-fields.js](../../services/backend/team-message-fields.js)) | Add the `team_message` row kind and the session's `team_status` / `team_pinned` fields (row 223). |

Each upgrade is idempotent and runs on every load. The matching one-line
comments beside each `repairSessionForV*` helper in
[session-store-migrations.js](../../services/backend/session-store-migrations.js)
are part of the migration lifecycle contract: future schema bumps should add the
same short summary next to the new repair helper.

### On-disk shape: base plus journal (schema 23)

Under `{userData}/sessions/` a chat and the index are each a base file plus
append-only journals, written by `JournaledJsonStore`
([journaled-json-store.js](../../services/backend/journaled-json-store.js),
record format in [session-journal.js](../../services/backend/session-journal.js)):

| File | Content |
|---|---|
| `<session_id>.json` | Base: `{"journal_epoch": N, "schema_version": 30, "session": {...}}` |
| `<session_id>.<N>.journal` | Delta records appended since base epoch N was written. |
| `_index.json` | Base: `{"journal_epoch": N, "schema_version": 30, "sessions": {...}}` |
| `_index.<N>.journal` | Delta records for the index (a changed summary is a `set`, a deleted chat an `unset`). |

- `journal_epoch` is the first key of a base. `0` or absent means the file was
  never journaled (a kill-switch write, or a profile from before schema 23); no
  journal is ever replayed over such a base. Every base replacement bumps the
  epoch, and the previous epoch's journal is kept until the next replacement.
- A journal is a header line plus one line per record
  (`J1 <byte length> <crc32> <json>`). A torn final record is the normal result of a
  crash and is dropped; a damaged record followed by more data is reported
  (`session_store.session_journal_damaged`) and the readable prefix is used.
- **The base alone may be stale between compactions.** A read is the base plus
  its journal; tools that read `<session_id>.json` directly must go through
  `JournaledJsonStore.readFile(path, { payloadKey: 'session' })` (index:
  `payloadKey: 'sessions'`) or they miss the newest messages.
- **Compaction** (a new base that contains everything) happens when a delta cannot
  be appended, when the journal passes its size limit (1 MiB or half the base,
  whichever is larger), on `dispose` / `flushAsync` (shutdown, backup, uninstall),
  on cache eviction, and when the oldest un-compacted change is 10 minutes old.
  A process's first write of a chat always replaces the base.
- If the rename of a newer base is lost to power failure, the older base plus its
  journal plus the next journal (header `continues: true`) rebuild the state.
  Process-kill safety is tested; power-loss safety holds as far as the
  platform's rename durability plus this one-generation retention.
- **Flag and kill switch.** The `session_journal` feature flag is default ON.
  `JENNY_ENABLE_SESSION_JOURNAL=0` makes every chat and index write a whole-file
  write again (an epoch-less base); journals already on disk are still read
  completely, and index journals are removed after the first whole-file index write.
  The shadow store never journals.
- **Downgrade.** A 1.3.x build (schema 22) that opens a profile written by this
  build sees a schema newer than it supports: it freezes the store (no writes) and
  logs `session_store.newer_schema_detected`. Chats saved at schema 23 do not open
  there, as with any schema bump, and it does not read journals. Returning to the
  newer build restores everything; the files are left untouched.
- The release-compat fixtures `userdata-v25-current` (un-compacted journals) and
  `userdata-v24-journal-recovery` (lost base rename) pin this layout;
  `userdata-v24-current` and `userdata-v23-current` are migration inputs.

### Chat-workspace coordination fields (schema 25)

[session-coordination-records.js](../../services/backend/session-coordination-records.js)
owns the pure normalizers and defaults for six top-level session fields
(row 59 checkpoint 2; plan `docs/plans/CHAT_WORKSPACE_UX_PARITY.md`, "Persistence,
migrations and compatibility"). `ElectronSessionStore` stays the only owner.

- Only `workspace_view` (`rail_visible`, per-section `disclosures` for
  environment/context/outputs/changes/background_tasks, `children_expanded`) with
  `coordination_revision` is written so far, through
  `createWorkspaceViewStore(store).write`: a closed patch schema, an
  `expected_revision` compare (mismatch is `revision_conflict`), a merge,
  `coordination_revision + 1`, then a forced `flushSession`. A flush failure
  returns `io_failed` and restores the in-memory record. Generic
  `updateSession` patches cannot write any of the six fields.
- `spawned_from`, `coordination_receipts`, `chat_proposals` and `session_mail`
  are inert containers: a well-formed v1 body is kept as it is, a malformed one
  becomes the default, and a container with an unknown future nested
  `schema_version` is preserved verbatim, reported frozen
  (`isCoordinationContainerFrozen`) and never written.
- Defaults are applied on every normalization, not only by `repairSessionForV25`,
  so a new, imported or restored chat gets them too. Session export (still format
  1) does not carry these fields, so an imported chat starts with a default view
  and `coordination_revision` 0.
- Downgrade: a schema-24 build opening a schema-25 profile freezes the store as
  with any newer schema (`session_store.newer_schema_detected`).

### Session schema 32: bookmarks (row 278)

`repairSessionForV32` (`services/backend/session-bookmarks.js`) drops malformed entries of a chat's optional `bookmarks`
list and entries whose message is gone. A chat without the field is unchanged. A plain import or a branch starts with
none; a trusted restore keeps them. An older build freezes the store as with any newer schema.

### Template for the next migration

For the next incompatible session shape, bump `STORE_SCHEMA_VERSION` to 33,
add/export a pure idempotent `repairSessionForV33(session)` helper, and append
`[33, repairSessionForV33]` to `SESSION_MIGRATION_STEPS` in
`services/backend/session-store-migrations.js`. The ordered `< threshold` loop
applies each relevant repair and re-normalizes linked-session IDs.

Cover v32 → v33, repeated normalization and forward-version write refusal with
focused migration/session-store tests. Update the schema registry (which imports
the live constant), this table and immutable release-compat fixtures together.
Do not rewrite existing historical fixtures or reset the schema to an older value.

**Invariants.**

- Supported older/current payloads normalize to `STORE_SCHEMA_VERSION`; future
  files are preserved and writes blocked by the storage owner. See
  ([session-store-migrations.js](../../services/backend/session-store-migrations.js)).
- Migrations run linearly with `<` bounds so an upgraded store re-runs later
  repairs even if it came from an earlier intermediate version.
- `normalizeLinkedSessionIds` is reapplied after every per-version repair to
  prevent cross-version drift in the session-link graph.
- If a store declares `schema_version > STORE_SCHEMA_VERSION`, Electron keeps a
  normalized read cache but blocks writes and logs
  `session_store.newer_schema_detected` / `session_store.newer_schema_write_blocked`.

## Jenny data archive schema

**Source of truth:** `services/data-lifecycle/archive-format.js` and the
immutable fixture under
`tests/release-compat/fixtures/jenny-archive-v1-plain/`.

Archive v1 is a directory format identified by `format: jenny-data-archive`
and `format_version: 1`. `archive.json` is the bounded public envelope;
`manifest.enc` plus randomized `payload/*.bin` is the default encrypted shape,
while explicit plain mode uses `manifest.json` plus `data/`. `COMPLETE` is the
last file written and only complete, read-back-verified archives may authorize
live-data cleanup.

Readers accept only known versioned KDF profiles and enforce entry/byte,
metadata, path, collision, device-name, ADS, authentication, and checksum
bounds before writing. Version 1 is immutable: a future writer must bump the
format version for incompatible changes, while future readers may add explicit
migrations without rewriting the v1 fixture. Full profile restore is
fresh-profile only, ignores archive workspace rows, and stages/preserves
rollback state before canonical stores open. Workspace-only restore is a
separate reviewed transaction: it writes and flushes a bounded same-volume
schema-v1 journal under `.jenny/.restore-staging` before plaintext extraction,
keeps originals until verified rollback copies are flushed, flushes each
restored target before advancing its completion journal, and uses that journal
to roll back interrupted mutations when the
workspace owner starts. Invalid or future recovery journals are preserved and
fail closed.

## Terminal repair store schema (JSON)

**Source of truth:** `TERMINAL_REPAIR_SCHEMA_VERSION = 1` in
[services/backend/terminal-repair-store.js](../../services/backend/terminal-repair-store.js).

The standalone `{userData}/terminal-repairs.json` store is recovery provenance,
not canonical conversation history. It exists only when a terminal became
visible but the coordinator could not prove the corresponding canonical write.
Each pending artifact is fenced by session incarnation and turn generation and
contains a bounded terminal snapshot: proposed messages, tool repairs, turn
events, preference patch, title, and renderer terminal payload. A nullable
`message` carries the visible reply when one exists; terminal-only failures are
represented without fabricating canonical content.

Schema v1 has two terminal states: `pending` and `discarded`, plus a durable
`discard_requested` intent used while tool/event cleanup is still incomplete.
Successful retry clears the artifact only after canonical durability is proven.
Discard remains hydratable until cleanup and the tombstone are durable. Session
deletion removes its artifacts through the normal actor-owned cleanup path.

Future schema files are preserved byte-for-byte and expose no pending rows to
the current runtime. All writes fail closed with `newer_schema`; this surface is
registered as `electron.terminal_repair_store` with forward policy
`preserve_future_block_write`. Compatibility fixtures live under
`tests/release-compat/fixtures/terminal-repair-v1-current/` and
`terminal-repair-v2-future/`.

## Shell config schema (JSON)

For the 1.1 candidate, v52 adds `uiLanguage`, `safetyMode` and
`unattendedGuardMinutes`. V53 adds normalized `commandSandbox` configuration,
defaulting off for existing profiles. The additive `use24HourTime` preference
defaults false and does not require another schema bump. The additive
`commandSandbox.mode` (`copy | synced`, row 106) needs none either: a missing
key reads `copy` for a profile that already had the sandbox on and `synced`
otherwise. V54 introduces runtime defaults, v55 the automatic-approval streak cap, v56
workspace split-pane state, v57 the default-zoom migration, v58 retires hidden
token-budget/compaction tuning overrides, v59 drops retired Home weather
coordinates, v60 seeds sparse `workspace.tabPanes` for two-pane workspaces
(row 190 Wave 3), v62 (subsuming v61) clears pre-Nov-11 and Nov-11 work-budget
raises while keeping intentional lowerings, and v63 introduces the
`commandSandbox` intro migration distinguishing brand-new profiles from existing
ones (row 214 Q3). Older schema notes below explain earlier transitions rather than
the complete current shape.
Hosted configuration and command-worker journals are separate contracts; see
[hosting operations](HOSTED_JENNY.md) and
[desktop sandbox operations](DESKTOP_COMMAND_SANDBOX.md).

**Source of truth:** `CONFIG_VERSION = 63` in
[services/shell-config-migrations.js](../../services/shell-config-migrations.js)
(re-exported by [services/shell-config-state.js](../../services/shell-config-state.js)), consumed
by [services/shell-config-service.js](../../services/shell-config-service.js).

The persisted file is `{userData}/shell-config.json`. It owns display-safe shell
settings only: workspace/project preferences, feature/tool toggles, local-engine
defaults, chat UI/zoom, telemetry consent, reminders, runtime limits, memory
capture suggestions and skills. Retired speech, weather and tips surfaces do
not become active merely because an older file contains their keys. Secret values stay out of this file per the
[credential storage policy](#credential-storage-policy).

Schema v36 splits Workspace IDE persistence into global `preferences` and up to
ten LRU root-local buckets keyed by a stable root identity. Open tabs, active
tab, expanded directories, stage surface, and preview target are root-local;
layout and editor preferences remain global. A v35 flat slice is promoted into
the configured root bucket. If no root was configured, path-bearing state is
dropped instead of being attributed to a future root. Schema v14's
`telemetry.crashReportingOptIn` remains consent metadata only; no Sentry DSN is
persisted in shell config.

Schemas v37–v41 normalize the Workspace IDE store, retire superseded
Settings controls. V38 preserves the prior effective workspace auto-save choice
while removing its feature override, moves legacy stream-inactivity tuning into
per-model state, and discards the unimplemented preserve-thinking preference.
V39 removes the memory-extraction, session-memory, and cron-scheduler overrides.
V40 explicitly discards `cost_tracker`; usage diagnostics are no longer a
feature flag and cannot be disabled through persisted overrides.
V41 added the normalized `memory.captureSuggestions` preference. It was retired
on 2026-10-14 with regex memory capture (row 58 W1) without a version bump: a
stored key is dropped on load and nothing reads it.

**Forward-version guard.** If a loaded config declares `version > CONFIG_VERSION`,
`ShellConfigService` normalizes a read-only in-memory snapshot for stability but
blocks write paths, including deferred workspace-state writes. The original
future-version file is preserved byte-for-byte from this build's perspective.
Repeated write-block warnings are deduped per loaded future config version.
Structured WARN diagnostics use:

```
shell_config.newer_schema_detected
shell_config.newer_schema_write_blocked
```

Corrupt or unreadable config files route through `FileJsonStore` as
`store.corrupted`; production `main.js` passes the shell logger into
`ShellConfigService` so the event reaches the structured shell log.

## Usage history schema (JSON)

**Source of truth:** `USAGE_HISTORY_SCHEMA_VERSION = 5` in
[services/usage-history-service.js](../../services/usage-history-service.js),
persisted as `{userData}/usage-history.json` and registered as
`electron.usage_history`.

Schema v1 stores normalized per-turn rows only. Session, today, and cumulative
totals are derived on read so aggregates cannot outlive the 30-day/500-turn
retention policy. Rows require a bounded stable `stream_id`, falling back to
`request_id`; malformed rows are isolated and retry identities deduplicate.
Retention keeps timestamps at the exact 30-day cutoff, then retains the newest
500 by timestamp and stable identity.

v3 (row 166 P2c) adds three prompt-cache counters per row (`cache_read_input_tokens`,
`cache_creation_input_tokens`, `cache_creation_1h_input_tokens`) and the `estimated` cost
source, priced in Electron from the bundled API-provider catalog. An older file loads with the
counters at 0 and its stored cost fields kept, and the load repair rewrites it at v3; a stored
row is never re-priced.

v4 (row 166) adds rows of `kind` `helper` or `summary` (`record_id` `aux:<id>`, `calls`,
`unreported_calls`) and `parent_session_id` on a helper session's rows. The 500-row limit counts
turns; helper and summary rows stay as long as the turns of the same span. An older file is not
back-filled: `auxiliary_since` records when it was upgraded, and the Usage page names that date.

A missing store is established before the undated legacy `cost-tracker.json` is
retired; legacy aggregates are never synthesized into dated turns. A future
schema is preserved byte-for-byte and all writes fail closed. Clear and
session-removal mutations persist their candidate row set before replacing
in-memory state, so write failure preserves both detail and derived totals.

## Usage rollup schema (JSON)

**Source of truth:** `USAGE_ROLLUP_SCHEMA_VERSION = 2` in
[services/usage-rollup.js](../../services/usage-rollup.js), persisted as
`{userData}/usage-rollup.json` and registered as `electron.usage_rollup`
(row 98, the Home Usage section).

The rollup is a durable per-local-day aggregate (turns, tokens, generation
time, a 24-slot hour histogram and up to 12 models per day) that outlives the
history retention. It holds no session ids or content, so chat deletes and the
primary-chat reset leave it; `usage.clearHistory` clears it with the history.
It is seeded from the retained history rows only when the file is missing.
Past 1830 daily buckets the oldest merge into `archived`, so lifetime totals
stay exact. A corrupt, wrong-shape, unreadable or future-schema file is kept
byte-for-byte and writes fail closed until Clear usage. v2 (row 166 P2c) adds the three
prompt-cache counters and `estimated_cost_usd` per day and per model; a v1 file loads with
them at 0 and is rewritten at v2.

## Personality workspace schema (JSON)

**Source of truth:** `PERSONALITY_WORKSPACE_SCHEMA_VERSION = 3` in
[services/personality-workspace-service.js](../../services/personality-workspace-service.js), persisted as
`personality/default-workspace/.personality-state.json` under Electron's
`userData` directory.

The v2-to-v3 migration ([services/personality-workspace-migration.js](../../services/personality-workspace-migration.js))
collapses the five-file personality workspace into three user-owned files
(`PERSONALITY.md`, `USER.md`, `MEMORY.md`) and archives retired inputs
(`IDENTITY.md`, `SOUL.md`, `memory/**`) byte-identical under `legacy/` without
rewriting user bytes in place. It is journalled and transactional (rolling back
on failure), idempotent, and self-healing (missing or malformed state reads as
v1 while never overwriting an existing non-placeholder `PERSONALITY.md`). The
earlier v1-to-v2 step replaced only stock templates matching frozen SHA-256
hashes and retired `BOOTSTRAP.md`/`.bootstrap-state.json`. Versions greater
than 3 reject reads and writes without modifying workspace files. Chat treats
the advanced block as optional, emits a bounded
`chat.personality_compile_failed` warning, and continues with the canonical
runtime profile.

## Tool config schema metadata

**Source of truth:** display-safe per-tool configuration metadata lives in
[services/tools/tool-manifest.json](../../services/tools/tool-manifest.json).
Electron derives the schema through
[services/tool-config-schema.js](../../services/tool-config-schema.js) with
`TOOL_CONFIG_SCHEMA_VERSION = 2`; the Python sidecar validates and exposes the
same manifest metadata through `ConfigField` in
[sidecar/ai/tools/config_utils.py](../../sidecar/ai/tools/config_utils.py) and
the descriptor catalog in
[sidecar/ai/tools/catalog.py](../../sidecar/ai/tools/catalog.py).

The current schema describes display-safe tool toggles for the existing nested
`tools` shell-config object. Adding a new toggle field to `config_schema`
automatically adds the field's default to normalized shell config and to the
existing `features.getState()` payload under additive `toolConfig` metadata.
Feature-settings availability for manifest-backed tool toggles is derived from
the same schema, with explicit platform/workspace overrides kept in the
feature-settings service.
This default merge does not require a shell-config version bump when the stored
shape remains the same nested `tools` object with an optional new key.

Current supported storage/type is config-backed boolean toggles only. Toggle
defaults must be booleans, malformed optional metadata fails manifest
validation, and duplicate field keys are accepted only when the display
definition matches exactly and the duplicate merely contributes additional
`tool_ids`. Password-style fields are rejected until a SecureStore-backed
storage mode exists and is documented here. Sentry DSNs, API keys, OAuth tokens,
and other secret values still follow the
[credential storage policy](#credential-storage-policy).

## Session export format

**Source of truth:** `EXPORT_FORMAT_VERSION = 2` in
[services/backend/session-export-import.js](../../services/backend/session-export-import.js).

Session export payloads carry:

```jsonc
{
  "format": "jenny-session-export",
  "format_version": 2,
  "session": { "...": "..." }
}
```

Version 2 (row 59 checkpoint 4, 2026-10-15) may carry attributed `role:"context"`
rows (`kind` `session_message` or `session_message_receipt` with their
`session_message` envelope); a v1 reader would coerce them to assistant text,
so the bump keeps older builds from importing them. An export writes version 2
only when its transcript holds a context row; every other export stays version 1
and still imports into 1.4.x. Imported context rows are
re-validated and stay inert history: an import never creates inbox, outbox or
grant state. Import accepts versions 1 and 2, treats a missing `format_version` as
legacy v1, and refuses `format_version > EXPORT_FORMAT_VERSION` before creating
a session or restoring attachments. The structured error is
`SessionImportError` with reason `unsupported_format_version` and the existing
format-mismatch code (`CMP-PERSIST-0002`).

## Scheduled task store schema (JSON)

**Source of truth:** `SCHEDULED_TASKS_SCHEMA_VERSION = 4` in
[services/scheduler-schema-version.js](../../services/scheduler-schema-version.js).
The scheduler service imports that lightweight constant so status registry reads
do not load the full scheduler runtime.

The scheduled-task file lives at `<workspaceRoot>/.jenny/scheduled_tasks.json`
when a tools workspace root is configured, otherwise under the app-owned
background runtime directory. The schema stores automation rows only. No task
is seeded by default. Version-2 and version-3 planner/verifier and auto-dream
records are migration inputs: normalization drops them, writes version 4, and
never dispatches them.

Registry task rows use this shape:

```json
{
  "id": "automation:project_health",
  "task": "project_health",
  "kind": "automation",
  "enabled": true,
  "trigger": { "type": "interval", "interval_seconds": 86400 },
  "policy": {
    "requires_feature_flags": ["tools_automations_enabled"],
    "defer_when_chat_active": true
  },
  "input": {
    "task_spec": "Run a read-only project health check.",
    "tool_grants": ["filesystem", "git"],
    "isolation": { "mode": "read_only" }
  },
  "retention": { "max_runs": 20, "max_log_bytes": 20000 },
  "automation_runs": [],
  "last_status": "",
  "last_reason": "",
  "last_started_at": "",
  "last_result_at": "",
  "last_completed_at": "",
  "updated_at": ""
}
```

Unknown and non-automation task ids in current-version payloads are dropped
during normalization and never executed. Automation rows may carry a bounded
interval trigger; malformed, non-positive,
or fractional interval values normalize to the registry fallback before the
payload is written back.

**Forward-version guard.** If the file declares
`version > SCHEDULED_TASKS_SCHEMA_VERSION`, scheduler write paths preserve the
future payload and no-op with structured WARN diagnostics. Repeated warning
pairs are deduped per active task path/version while the future payload remains
loaded:

```
scheduler.tasks_newer_schema_detected
scheduler.tasks_newer_schema_write_blocked
```

The scheduler does not execute tasks from a future-version task store. Generic
read helpers can still return a current-version default view for callers that
need a safe shape, but service write/execute paths must use the guard before
normalizing or persisting.

## Runtime config schema

**Source of truth:** `RuntimeConfig` dataclass at
[sidecar/ai/config.py:47](../../sidecar/ai/config.py); parser
`parse_runtime_config` at
[sidecar/ai/config.py:362](../../sidecar/ai/config.py).

### Policy: tolerant, logged, never rejected

`parse_runtime_config` does not raise on unknown top-level keys. Instead:

- It enumerates `_KNOWN_TOP_LEVEL_KEYS`
  ([sidecar/ai/config.py](../../sidecar/ai/config.py)) — the single source of
  truth for what the parser reads.
- On load, any string key in `raw_config` that isn't in that frozenset produces
  exactly one structured WARN per load:

  ```
  event=ai.config.unknown_keys
  level=WARNING
  data={"keys": [...sorted...], "source": "runtime_config"}
  ```

- Every known key has a validated default. Out-of-range values silently fall
  back to the default; this is intentional — the config layer is a boundary
  that never trusts input.

This policy means:

- Forward-compat: a newer renderer sending extra keys doesn't crash an older
  sidecar. The WARN makes drift visible.
- No rejection means no migration hook is required to land a new config field.
  Add the key to `_KNOWN_TOP_LEVEL_KEYS` **and** `RuntimeConfig` **and** the
  parser in the same change; the WARN will stop firing.

### Adding a new config key

1. Add the field to `RuntimeConfig` with a typed default.
2. Add a parser line inside `parse_runtime_config` that reads `raw_config.get(...)`.
3. Add the key to `_KNOWN_TOP_LEVEL_KEYS`.
4. Pass the parsed value to the `RuntimeConfig(...)` constructor call at the
   bottom of the function.

### Deprecating a config key

1. Keep the key in `_KNOWN_TOP_LEVEL_KEYS` for one release (silences the WARN).
2. Stop reading it in `parse_runtime_config`.
3. Remove the field from `RuntimeConfig`.
4. After one release, remove from `_KNOWN_TOP_LEVEL_KEYS`. Any lingering
   sender will then see the `ai.config.unknown_keys` WARN.

### Renaming a config key

Treat as deprecate + add:

1. Read both the old and new name during the overlap release.
2. Log a WARN if both are present (prefer new).
3. After one release, remove the old-name read.

## Ollama catalog cache schema (JSON)

**Source of truth:** sidecar-owned
[sidecar/ai/engines/ollama_catalog_cache.py](../../sidecar/ai/engines/ollama_catalog_cache.py)
exports `SCHEMA_VERSION = 1` and owns the derived `ollama-catalog.json`
payload. Managed sidecars write the cache below `electron_state_root`; direct
or headless sidecars fall back to `~/.companion/ollama-catalog.json`.

The live Ollama daemon remains authoritative. `models.list` uses live
`GET /api/tags` results when available, records the daemon version from
`GET /api/version` when available, and writes normalized model entries with
`cached_at` / `expires_at` metadata. If live discovery later fails, sidecar may
return a matching cached catalog as additive `source: "cache"` and
`stale: true` model-list metadata. Known daemon-version mismatches are not
reused; when the current daemon version cannot be established, the latest
same-base-url cache may be used. Local Ollama manifest fallback remains after
cache miss.

Future cache schema payloads (`schema_version > SCHEMA_VERSION`) are preserved:
older builds skip reads and block writes instead of downgrading the file.
`schema_version` must be an integer or digit-only string; booleans, decimals,
and other malformed values are ignored. Corrupt or unknown older cache payloads
are ignored and rewritten only after a fresh live discovery succeeds.
Current-schema cache reads and rewrites sanitize model entries to display-safe
Ollama catalog fields only (`id`, known boolean `capabilities`, and
`template_family`); malformed entries are dropped rather than surfaced through
`models.list`. The cache stores display-safe metadata only and is safe to
delete; it is derived state, not a source of truth.

## Plugin platform schemas (retired)

The plugin platform was removed (2026-10-05). Its schema-registry entries
(`electron.plugin_catalog_sources`, `electron.plugin_contract_set`,
`electron.plugin_generation_store` and `sidecar.plugin_contract_set`) are no
longer registered, and the frozen plugin contract families and their generator
are gone. Jenny never reads or migrates a leftover `<userData>/plugins/`
folder; it stays on disk and the uninstaller removes it. The one exception is
the legacy ChatGPT sign-in choice, which is read once from an old plugin store
file before the first ChatGPT start. Session data from the retired image plugin
is covered by the session-store migrations above.

## Standalone MCP configuration schema (JSON)

Electron registers `electron.mcp_servers` schema v2 (the constant lives in
`services/mcp-config-store.js`). Each stdio or gated-SSE row stores an explicit
`enabled` value and a trust record binding configuration digest,
advertised-tools digest, review timestamp, and pending/approved status. Only
enabled, approved rows are forwarded during sidecar initialization, along with
the approved tools digest.

Schema v2 (2026-10-12, roadmap row 53) adds optional row keys: `env` (stdio;
at most 16 `^[A-Z][A-Z0-9_]{1,63}$` keys, string values up to 1,024 characters
without control characters), `memory_limit_mb` (stdio, 256..8192),
`max_processes` (stdio, 1..32), `request_timeout_seconds` (stdio, 1..1800),
`inspect_timeout_seconds` (stdio and SSE, 1..180) and `read_only_auto_allow`
(stdio and SSE, a boolean; any other value is `read_only_auto_allow_invalid`;
the sidecar reads only a literal `true`). A stdio-only key on an SSE
row is `unknown_server_fields`. `env` keys the stdio containment sets or passes
through, keys containing `PATH`, `OPTIONS` or `OPTS`, and runtime option or
loader families (`NODE_*`, `NPM_*`, `YARN_*`, `PNPM_*`, `COREPACK_*`, `JAVA_*`,
`_JAVA_*`, `JDK_*`, `ELECTRON_*`, `PERL*`, `RUBY*`, `DOTNET_*`, `PYTHON*`, `LD_*`,
`DYLD_*`, `JENNY_*`, `XDG_*`, `WINDIR`, `AUTHORIZATION`) are `reserved_env_key`;
the sidecar parser mirrors the rule and its bounds (an out-of-range value there
falls back to the field default, as every bounded sidecar config value does); secret-like names (`TOKEN`, `SECRET`,
`PASSWORD`, `API_KEY`, `PRIVATE`) are `plaintext_secret`. All keys are covered
by the configuration digest, but a key is stored only when the row carries it:
no default is injected, so a row without them keeps its exact v1 digest and
approval. A v1 document loads in place with its `enabled` values and trust
records (`migrated: true`, status `schemaVersion` 1) and is written as v2 by the
next change. Version 3 or later stays read-only as `future_schema`.

A valid unversioned legacy document is atomically migrated with every row
disabled and pending review. Existing `secret_ref` values and safeStorage
ciphertext are unchanged. Plaintext secret fields, unknown lossy fields,
malformed rows (including a rejected v2 key), duplicates, and future schemas
leave the original file untouched, expose read-only remediation status, and
forward no server. Writes use staged atomic replacement plus post-write
verification and retain the prior effective configuration on failure. Release
compatibility is pinned by `tests/release-compat/test_mcp_config_compat.js` and
its missing, legacy, legacy-v1-approved, current (v2 with `env`), malformed,
plaintext-secret, plaintext-secret-env, reserved-env, and future (v3) fixtures.

The additive `mcp.inspect` request shares `API_VERSION` negotiation and adds no
notification, turn-event kind, or durable sidecar state. Configuration edits or
`CMP-MCP-0009` tool-surface drift invalidate approval and return the row to
disabled/pending review. See
[MCP servers](../TOOLS.md#mcp-servers) for the trust model.

## File access rules schema (JSON)

**Source of truth:** `FILE_ACCESS_SCHEMA_VERSION = 1` in
[services/tools/file-access-rules.js](../../services/tools/file-access-rules.js) (row 252).

Persisted in its own JSON file under Electron's `userData` (separate from
`tool-permissions.json` so older builds keep reading permission documents and
permission exports never carry external file grants). The closed document keys
are `revision`, `rules` (at most `MAX_FILE_ACCESS_RULES = 200`), and
`schema_version`; each rule holds `created_at`, `id` (`far_<32 hex>`), `kind`
(`file` or `folder`), `path`, `project_id`, and `root_id`. Rules are read-only,
desktop-Settings-only, and re-validated on every read against the physical target
and project folder identity. Future schemas stay read-only and block writes.

## Team schemas (JSON)

Team data spans the member client record under `<userData>/team/<team_id>/` and
the team host stores under the host profile:

- **Member client record:** [services/team/client-file.js](../../services/team/client-file.js) — `CLIENT_SCHEMA_VERSION = 2` (adds local drafts and unsent outbox; migrates v1 forward) and `INTERNET_SCHEMA_VERSION = 3` (written only when `host_name` or `relay_url` is set so LAN records stay v2-compatible). Unknown or newer versions are refused without rewriting.
- **Team chat & channel stores:** [services/host/team-chat-schema.js](../../services/host/team-chat-schema.js) — message/index/segment `SCHEMA_VERSION = 1`, channel document `CHANNEL_SCHEMA_VERSION = 5` (v2 `participants`, v3 profile/archive, v4 `project_id` for `project_sub`, v5 channel `jenny` settings and `jenny_log`), and read state `READ_SCHEMA_VERSION = 2` (per-thread `read_seq`).
- **Team membership, audit & project rules:** [server/team/member-schema.js](../../server/team/member-schema.js) (`SCHEMA_VERSION = 4`), [server/team/audit-log.js](../../server/team/audit-log.js) (`AUDIT_SCHEMA_VERSION = 8`), [server/team/project-audit.js](../../server/team/project-audit.js) (`PROJECT_AUDIT_SCHEMA_VERSION = 5`), [server/team/project-rules-store.js](../../server/team/project-rules-store.js) (`PROJECT_RULES_SCHEMA_VERSION = 2`), and [server/team/usage-log.js](../../server/team/usage-log.js) (`USAGE_LOG_SCHEMA_VERSION = 1`).
- **Team collaboration & execution stores:** [server/team/collab-contract.js](../../server/team/collab-contract.js) (`SCHEMA_VERSIONS`: `session_store: 30`, `channel: 5`, `conv_threads: 1`, `project_brain: 1`, `project_policy: 2`, `project_snapshots: 1`, `project_runner: 1`, `parked_approvals: 1`, `channel_briefs: 1`), plus [server/team/execution/execution-store.js](../../server/team/execution/execution-store.js) (`SCHEMA_VERSION = 1`) and [server/team/execution/dep-prepare.js](../../server/team/execution/dep-prepare.js) (`SCHEMA_VERSION = 1`).
- **Project boards (desktop & team host):** [services/boards/board-ids.js](../../services/boards/board-ids.js) (`BOARD_SCHEMA_VERSION = 1`, registered as `electron.project_boards`), plus host board index/journal/proposals v1 under `server/team/boards/`.

## Desktop Remote Control schemas

**Source of truth:** [services/remote/remote-contracts.js](../../services/remote/remote-contracts.js)
(`REMOTE_PROTOCOL_VERSION = 1`) and [services/remote/remote-device-store.js](../../services/remote/remote-device-store.js)
(`RECORD_SCHEMA = 1`).

Paired-device records live exclusively in Electron `safeStorage` under
`remote_control:v2:record` (with push/webhook secrets under
`remote_control:v2:vapid` and `remote_control:v2:webhook_token` in
[services/remote/remote-push.js](../../services/remote/remote-push.js)). The
retired v1 key `remote_control:record` is purged at startup and never read or
written. All `/api/remote/v1` wire operations use closed Ajv schemas (`additionalProperties: false`).

## FileJsonStore corruption policy

**File:** [services/backend/file-json-store.js](../../services/backend/file-json-store.js).

### Before

`read()` caught non-ENOENT errors and logged only via `console.error`
(finding K6). Corrupted stores looked like first-launch to the caller with no
structured log trail.

### After (2026-04-20)

`FileJsonStore(filePath, options?)` accepts an optional `{ logger }` callback
where `logger(level, event, data)` matches the `_emitServiceLog` signature used
across `services/backend/`. On non-ENOENT read failure the constructor-supplied
logger is invoked with:

```
level  = 'WARN'
event  = 'store.corrupted'
data   = { filePath, errorCode, errorMessage }
```

`console.error` is preserved as a defense-in-depth fallback so a missing
logger never silences corruption.

### Consumer guidance

New call sites with a service reference that has `_emitServiceLog` SHOULD pass
a logger:

```js
this.store = new FileJsonStore(filePath, {
  logger: (level, event, data) => service._emitServiceLog(level, event, data),
});
```

The nine single-argument call sites counted on 2026-04-20 are historical
Bundle 5C evidence, not a current count or pending task list. New ownership should
follow the current service composition and structured logging contract.

Current stores also distinguish absent, malformed and unreadable files through
`readWithStatus`. Owners retry transient reads and preserve damaged bytes through
`services/backend/corrupt-file-preserve.js` before replacement; unreadable files
are not moved aside as corruption. Credential-file health separately blocks
writes when prior bytes cannot safely be read/preserved. Writes flush their temp
file before atomic rename; directory flush is best effort on POSIX and skipped
on Windows. Durability claims use the store's settled generation/commit proof,
not an in-memory update or a merely scheduled debounced write.

## Cache boundary marker (accepted risk)

**Finding:** O15 of the review doc — the cache-split marker
`<!-- CACHE_BOUNDARY -->` at
[sidecar/ai/context/prompt_cache.py:11](../../sidecar/ai/context/prompt_cache.py)
is a literal HTML comment. A tool output containing the exact bytes would
misalign the cache split.

**Status:** accepted risk. Bundle 5B shipped
[sidecar/ai/tools/prompt_marker_guard.py](../../sidecar/ai/tools/prompt_marker_guard.py),
which is wired into `sanitize_tool_output`
([sidecar/ai/tools/sanitization.py](../../sidecar/ai/tools/sanitization.py))
and neutralizes the marker in every tool-originated payload before it can
reach the cache splitter.

No code change for this finding. If a non-tool-originated path is ever added
that writes arbitrary text across the cache boundary without passing through
sanitization, revisit this section and either (a) route that path through
`neutralize_prompt_markers` as well, or (b) switch the marker to a UUID-derived
sentinel (breaking change; would require flushing on-disk caches).
