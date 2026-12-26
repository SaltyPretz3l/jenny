"""Row 236 W4.3: checkpoint hot path and gzip snapshot objects.

# new-test-file: test_file_history_lifecycle.py would pass 600 lines; these cover the new
# snapshot surface (gzip objects, pre-read reuse, checked dedupe, the sweep skip).
"""

from __future__ import annotations

import gzip
import hashlib
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from sidecar.ai.routing.mutation_change_set_lifecycle import MutationChangeSetLifecycle
from sidecar.ai.tools.builtins import checkpoint_records
from sidecar.ai.tools.builtins import file_history as file_history_module
from sidecar.ai.tools.builtins import settings as tool_settings
from sidecar.ai.tools.builtins.edit_file import edit_file_tool
from sidecar.ai.tools.workspace import WorkspaceGuard
from sidecar.ai.tools.workspace_mutation_journal_contract import workspace_identity
from sidecar.ai.tools.workspace_mutation_journal_store import WorkspaceMutationJournalStore
from sidecar.ai.tools.workspace_store import GuardedWorkspaceStore

CHANGE_SET_ID = "01990f9a-8c51-7ad2-a8be-41190e0e3701"
LARGE_LINE = "a compressible line of checkpoint text that repeats many times over\n"


def _large_text(marker: str, size: int = 300 * 1024) -> str:
    body = LARGE_LINE * (size // len(LARGE_LINE) + 1)
    return f"{marker}\n{body}"


def _backups(root: Path) -> Path:
    return root / ".jenny" / "backups"


def _snapshot(root: Path, info: file_history_module.CheckpointInfo) -> Path:
    assert info.display_path is not None
    return root / Path(info.display_path)


@pytest.fixture
def flags():  # type: ignore[no-untyped-def]
    saved = dict(tool_settings._FEATURE_FLAGS)

    def configure(**values: bool) -> None:
        tool_settings.configure_shell_security({**saved, **values})

    try:
        yield configure
    finally:
        tool_settings.configure_shell_security(saved)


class _CountingSha256:
    """Stands in for ``file_history.hashlib``: counts full-content digests."""

    def __init__(self, content_size: int) -> None:
        self.content_size = content_size
        self.full_digests = 0

    def sha256(self, data: bytes = b"") -> object:
        if len(data) == self.content_size:
            self.full_digests += 1
        return hashlib.sha256(data)


def _journaled_guard(tmp_path: Path) -> tuple[Path, WorkspaceGuard, WorkspaceMutationJournalStore]:
    root = tmp_path / "workspace"
    root.mkdir()
    store = WorkspaceMutationJournalStore(tmp_path / "recovery")
    guard = WorkspaceGuard(str(root), mutation_journal=MutationChangeSetLifecycle(store, root))
    return root, guard, store


def _edit(guard: WorkspaceGuard, name: str, old: str, new: str, call: str = "edit") -> object:
    return edit_file_tool(
        {
            "file_path": name,
            "old_string": old,
            "new_string": new,
            "_jenny_session_id": "session",
            "_jenny_turn_id": "turn",
            "_jenny_tool_call_id": call,
            "_jenny_change_set_id": CHANGE_SET_ID,
        },
        guard,
    )


# ── the edit_file checkpoint reuses the verified pre-read bytes ─────────────


def test_journaled_edit_never_rereads_or_rehashes_the_target_for_its_checkpoint(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, guard, _store = _journaled_guard(tmp_path)
    original = "UNIQUE MARKER\n" + "first line\nsecond line\n" * 2_000
    (root / "notes.txt").write_text(original, encoding="utf-8")
    reads: list[Path] = []
    real_read = GuardedWorkspaceStore.read_workspace_source

    def counting_read(self, source, **kwargs):  # type: ignore[no-untyped-def]
        reads.append(source)
        return real_read(self, source, **kwargs)

    monkeypatch.setattr(GuardedWorkspaceStore, "read_workspace_source", counting_read)
    digests = _CountingSha256(len(original.encode("utf-8")))
    monkeypatch.setattr(file_history_module, "hashlib", digests)

    result = _edit(guard, "notes.txt", "UNIQUE MARKER", "EDITED MARKER")

    assert result.success is True  # type: ignore[attr-defined]
    assert reads == [], "the checkpoint re-read the file edit_file had just read"
    assert digests.full_digests == 0, "the checkpoint re-hashed the verified pre-read bytes"
    snapshots = list(_backups(root).glob("*@v1.bak"))
    assert [path.read_text(encoding="utf-8") for path in snapshots] == [original]


def test_a_file_swapped_after_the_plan_falls_back_to_a_reread_and_refuses(
    tmp_path: Path,
) -> None:
    target = tmp_path / "notes.txt"
    target.write_bytes(b"planned bytes\n")
    data = target.read_bytes()
    stat = target.stat()
    pre_read = file_history_module.PreReadSource(
        data=data, sha256=hashlib.sha256(data).hexdigest(),
        size=stat.st_size, mtime_ns=stat.st_mtime_ns,
    )
    with file_history_module.checkpoint_lock_for(target, tmp_path, timeout_seconds=5.0):
        planned = file_history_module.plan_checkpoint(target, tmp_path, pre_read=pre_read)
        target.write_bytes(b"changed by someone else\n")
        with pytest.raises(file_history_module.ToolExecutionFailure) as raised:
            file_history_module.materialize_checkpoint_plan(target, tmp_path, planned)
    assert "checkpoint identity changed" in raised.value.message


def test_dedupe_does_not_read_a_snapshot_this_process_wrote(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "notes.txt"
    target.write_bytes(b"hello\n")
    assert file_history_module.create_checkpoint(target, tmp_path).created is True
    read_names: list[str] = []
    real_read = GuardedWorkspaceStore.read

    def counting_read(self, ref, **kwargs):  # type: ignore[no-untyped-def]
        read_names.append(ref.parts[-1])
        return real_read(self, ref, **kwargs)

    monkeypatch.setattr(GuardedWorkspaceStore, "read", counting_read)

    second = file_history_module.create_checkpoint(target, tmp_path)

    assert second.created is False
    assert [name for name in read_names if "@v" in name] == []


@pytest.mark.parametrize("gzipped", [False, True])
def test_a_planted_snapshot_is_never_taken_for_the_files_content(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, gzipped: bool
) -> None:
    """JB-379: a cloned project can bring metadata and an object that disagree."""
    data = b"known content\n" * (30_000 if gzipped else 1)
    target = tmp_path / "notes.txt"
    target.write_bytes(data)
    first = file_history_module.create_checkpoint(target, tmp_path)
    snapshot = tmp_path / str(first.workspace_relative_path)
    planted = b"planted bytes\n" * (30_000 if gzipped else 1)
    snapshot.write_bytes(gzip.compress(planted, mtime=0) if gzipped else planted)
    metadata_path = next(snapshot.parent.glob("*.json"))
    metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    stored = snapshot.read_bytes()
    prefix = "stored_" if gzipped else ""
    metadata["last_snapshot"][f"{prefix}byte_size"] = len(stored)
    metadata["last_snapshot"][f"{prefix}sha256"] = hashlib.sha256(stored).hexdigest()
    metadata_path.write_text(json.dumps(metadata), encoding="utf-8")
    monkeypatch.setattr(checkpoint_records, "_KNOWN_OBJECTS", {})  # a new process

    second = file_history_module.create_checkpoint(target, tmp_path)

    assert second.created is True and second.version == 2
    saved = (tmp_path / str(second.workspace_relative_path)).read_bytes()
    assert (gzip.decompress(saved) if gzipped else saved) == data


def test_an_honest_snapshot_from_an_earlier_run_is_still_reused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "notes.txt"
    target.write_bytes(b"hello\n" * 60_000)
    first = file_history_module.create_checkpoint(target, tmp_path)
    monkeypatch.setattr(checkpoint_records, "_KNOWN_OBJECTS", {})

    second = file_history_module.create_checkpoint(target, tmp_path)

    assert second.created is False
    assert (second.byte_size, second.sha256) == (first.byte_size, first.sha256)


def test_checkpoints_well_below_quota_skip_the_backups_sweep(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    first = tmp_path / "first.txt"
    second = tmp_path / "second.txt"
    first.write_text("one\n", encoding="utf-8")
    second.write_text("two v0\n", encoding="utf-8")
    assert file_history_module.create_checkpoint(first, tmp_path).created is True
    assert file_history_module.create_checkpoint(second, tmp_path).created is True
    listed: list[object] = []
    real_list = GuardedWorkspaceStore.list_entries

    def counting_list(self, parent, **kwargs):  # type: ignore[no-untyped-def]
        listed.append(parent)
        return real_list(self, parent, **kwargs)

    monkeypatch.setattr(GuardedWorkspaceStore, "list_entries", counting_list)
    for version in range(1, 4):
        second.write_text(f"two v{version}\n", encoding="utf-8")
        assert file_history_module.create_checkpoint(second, tmp_path).created is True

    assert listed == [], "a checkpoint far below both quotas listed .jenny/backups"


def test_a_batch_checkpoint_without_retention_makes_the_next_one_sweep(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    first = tmp_path / "first.txt"
    batch = tmp_path / "batch.txt"
    first.write_text("one\n", encoding="utf-8")
    batch.write_text("batch\n", encoding="utf-8")
    assert file_history_module.create_checkpoint(first, tmp_path).created is True
    assert file_history_module.create_checkpoint(
        batch, tmp_path, apply_retention=False).created is True
    listed: list[object] = []
    real_list = GuardedWorkspaceStore.list_entries

    def counting_list(self, parent, **kwargs):  # type: ignore[no-untyped-def]
        listed.append(parent)
        return real_list(self, parent, **kwargs)

    monkeypatch.setattr(GuardedWorkspaceStore, "list_entries", counting_list)
    first.write_text("one changed\n", encoding="utf-8")
    assert file_history_module.create_checkpoint(first, tmp_path).created is True
    assert listed, "a snapshot the tally never saw must not let the next checkpoint skip"


def test_a_sweep_still_runs_near_the_count_quota(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(file_history_module, "MAX_BACKUP_SNAPSHOTS", 4)
    target = tmp_path / "hot.txt"
    for version in range(6):
        target.write_text(f"version {version}\n", encoding="utf-8")
        assert file_history_module.create_checkpoint(target, tmp_path).created is True
    assert len(list(_backups(tmp_path).glob("*@v*.bak"))) == 4


# ── gzip snapshot objects ───────────────────────────────────────────────────


def test_a_large_snapshot_is_gzipped_and_its_signature_is_the_object_on_disk(
    tmp_path: Path,
) -> None:
    target = tmp_path / "large.txt"
    content = _large_text("v1").encode("utf-8")
    target.write_bytes(content)

    info = file_history_module.create_checkpoint(target, tmp_path)

    snapshot = _snapshot(tmp_path, info)
    assert snapshot.name.endswith("@v1.bak.gz")
    stored = snapshot.read_bytes()
    assert gzip.decompress(stored) == content
    assert len(stored) < len(content) // 10
    assert (info.byte_size, info.sha256) == (len(stored), hashlib.sha256(stored).hexdigest())
    assert info.object_id == f"backup:{snapshot.name}"
    paths = file_history_module.checkpoint_paths_for(target, tmp_path)
    metadata = json.loads((_backups(tmp_path) / f"{paths.file_hash}.json").read_text("utf-8"))
    token = metadata["last_snapshot"]["content_token"]
    assert token == f"{len(content)}:{hashlib.sha256(content).hexdigest()[:32]}"


def test_a_small_snapshot_stays_a_plain_bak(tmp_path: Path) -> None:
    target = tmp_path / "small.txt"
    target.write_bytes(b"small\n")
    info = file_history_module.create_checkpoint(target, tmp_path)
    assert _snapshot(tmp_path, info).name.endswith("@v1.bak")
    assert _snapshot(tmp_path, info).read_bytes() == b"small\n"


def test_plan_and_create_agree_on_a_gzip_object(tmp_path: Path) -> None:
    target = tmp_path / "large.txt"
    target.write_bytes(_large_text("planned").encode("utf-8"))
    planned = file_history_module.plan_checkpoint(target, tmp_path)
    actual = file_history_module.materialize_checkpoint_plan(target, tmp_path, planned)
    assert actual == planned
    assert _snapshot(tmp_path, actual).name.endswith(".bak.gz")


def test_an_unchanged_gzip_snapshot_is_deduped_with_its_stored_signature(tmp_path: Path) -> None:
    target = tmp_path / "large.txt"
    target.write_bytes(_large_text("same").encode("utf-8"))
    first = file_history_module.create_checkpoint(target, tmp_path)
    second = file_history_module.create_checkpoint(target, tmp_path)
    assert second.created is False
    assert (second.display_path, second.byte_size, second.sha256) == (
        first.display_path, first.byte_size, first.sha256,
    )


def test_flag_off_writes_plain_snapshots_but_versions_past_existing_gzip_ones(
    tmp_path: Path, flags,  # type: ignore[no-untyped-def]
) -> None:
    target = tmp_path / "large.txt"
    target.write_bytes(_large_text("v1").encode("utf-8"))
    first = file_history_module.create_checkpoint(target, tmp_path)
    assert _snapshot(tmp_path, first).name.endswith("@v1.bak.gz")
    paths = file_history_module.checkpoint_paths_for(target, tmp_path)
    (_backups(tmp_path) / f"{paths.file_hash}.json").unlink()  # force the listing path

    flags(backup_gzip=False)
    content = _large_text("v2").encode("utf-8")
    target.write_bytes(content)
    second = file_history_module.create_checkpoint(target, tmp_path)

    assert _snapshot(tmp_path, second).name == f"{paths.file_hash}@v2.bak"
    assert _snapshot(tmp_path, second).read_bytes() == content
    assert _snapshot(tmp_path, first).exists()


def test_retention_counts_both_suffixes_by_their_bytes_on_disk(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flags,  # type: ignore[no-untyped-def]
) -> None:
    for index in range(3):
        path = tmp_path / f"large-{index}.txt"
        path.write_bytes(_large_text(f"file {index}").encode("utf-8"))
        assert file_history_module.create_checkpoint(path, tmp_path).created is True
    flags(backup_gzip=False)
    plain = tmp_path / "plain.txt"
    plain.write_bytes(b"p" * 2_000)
    assert file_history_module.create_checkpoint(plain, tmp_path).created is True
    on_disk = sum(p.stat().st_size for p in _backups(tmp_path).glob("*@v*.bak*"))
    assert on_disk < 3 * 300 * 1024, "the fixture's gzip objects are small on disk"
    # The byte quota holds the on-disk total, so nothing is evicted ...
    monkeypatch.setattr(file_history_module, "MAX_BACKUP_TOTAL_BYTES", on_disk)
    file_history_module._apply_backup_retention(
        GuardedWorkspaceStore(tmp_path), active_use_age_source=SimpleNamespace(
            is_age_eligible=lambda _name, _ns: True))
    assert len(list(_backups(tmp_path).glob("*@v*.bak*"))) == 4
    # ... and the count quota sees the gzip objects too.
    monkeypatch.setattr(file_history_module, "MAX_BACKUP_SNAPSHOTS", 2)
    file_history_module._apply_backup_retention(
        GuardedWorkspaceStore(tmp_path), active_use_age_source=SimpleNamespace(
            is_age_eligible=lambda _name, _ns: True))
    assert len(list(_backups(tmp_path).glob("*@v*.bak*"))) == 2


def test_journal_recovery_signature_is_the_gzip_object_and_before_is_the_file(
    tmp_path: Path,
) -> None:
    root, guard, store = _journaled_guard(tmp_path)
    content = _large_text("journal")
    (root / "large.txt").write_bytes(content.encode("utf-8"))

    assert _edit(guard, "large.txt", "journal\n", "edited\n").success is True  # type: ignore[attr-defined]

    record = store.load(workspace_identity(root).workspace_id, CHANGE_SET_ID).record
    assert record is not None
    operation = record["operations"][0]
    recovery = operation["recovery_objects"][0]
    stored = (root / recovery["workspace_relative_path"]).read_bytes()
    assert recovery["workspace_relative_path"].endswith(".bak.gz")
    assert recovery["signature"]["sha256"] == hashlib.sha256(stored).hexdigest()
    assert recovery["signature"]["byte_size"] == len(stored)
    before = operation["destination"]["pre_signature"]
    assert before["sha256"] == hashlib.sha256(content.encode("utf-8")).hexdigest()
    assert gzip.decompress(stored) == content.encode("utf-8")


def test_the_retention_ledger_keeps_baselines_for_gzip_objects(tmp_path: Path) -> None:
    from sidecar.ai.tools import workspace_retention

    target = tmp_path / "large.txt"
    target.write_bytes(_large_text("ledger").encode("utf-8"))
    info = file_history_module.create_checkpoint(target, tmp_path)
    names = workspace_retention._live_backup_names(GuardedWorkspaceStore(tmp_path))
    assert _snapshot(tmp_path, info).name in names
