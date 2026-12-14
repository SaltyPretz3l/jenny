"""Guarded cleanup regression coverage for workspace-local generated state."""

from __future__ import annotations

import os
import threading
import time
from pathlib import Path
from unittest import mock

import pytest

from sidecar.ai.error_codes import CMP_TOOL_IO_FAILED
from sidecar.ai.tools.builtins import workspace_cleanup as cleanup_module
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.workspace_store import DeleteOutcome, GuardedWorkspaceStore
from tests.sidecar._platform_skips import make_dir_link, windows_only


def test_cleanup_noop_when_no_workspace_root() -> None:
    assert cleanup_module.cleanup_workspace_artifacts(None) == cleanup_module.CleanupResult()


def test_cleanup_noop_does_not_create_missing_jenny_dir(tmp_path: Path) -> None:
    result = cleanup_module.cleanup_workspace_artifacts(tmp_path)

    assert result == cleanup_module.CleanupResult()
    assert not (tmp_path / ".jenny").exists()


def test_cleanup_prunes_stale_tool_results_normally(tmp_path: Path) -> None:
    stale = tmp_path / ".jenny" / "tool-results" / "old-job"
    stale.mkdir(parents=True)
    (stale / "status.json").write_text("{}", encoding="utf-8")
    old_time = time.time() - cleanup_module.TOOL_RESULTS_MAX_AGE_SECONDS - 3600
    os.utime(stale / "status.json", (old_time, old_time))
    os.utime(stale, (old_time, old_time))

    result = cleanup_module.cleanup_workspace_artifacts(tmp_path)

    assert not stale.exists()
    assert result.tool_results_removed == 1


def test_cleanup_does_not_count_quarantined_delete_failure(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    stale = tmp_path / ".jenny" / "tool-results" / "old-job"
    stale.mkdir(parents=True)
    old_time = time.time() - cleanup_module.TOOL_RESULTS_MAX_AGE_SECONDS - 3600
    os.utime(stale, (old_time, old_time))

    monkeypatch.setattr(
        GuardedWorkspaceStore,
        "delete",
        lambda *_args, **_kwargs: DeleteOutcome(
            removed=False,
            quarantined=True,
            entries_removed=0,
        ),
    )

    result = cleanup_module.cleanup_workspace_artifacts(tmp_path)

    assert result.tool_results_removed == 0


def test_cleanup_never_deletes_artifact_sessions(tmp_path: Path) -> None:
    # WIDE-010: the sidecar cannot prove an artifact directory unreferenced
    # (Electron owns the persisted generated_artifacts references), so startup
    # cleanup must NEVER delete artifact session directories — regardless of
    # how many exist or how old their mtimes are. It only reports the count.
    artifacts = tmp_path / ".jenny" / "artifacts"
    artifacts.mkdir(parents=True)
    total = 25
    for index in range(total):
        session = artifacts / f"session-{index:02d}"
        session.mkdir()
        (session / "artifact.md").write_text("body", encoding="utf-8")
        os.utime(session, (100 + index, 100 + index))

    result = cleanup_module.cleanup_workspace_artifacts(tmp_path)

    survivors = sorted(entry.name for entry in artifacts.iterdir())
    assert survivors == [f"session-{index:02d}" for index in range(total)]
    assert result.artifact_sessions_found == total


def test_cleanup_isolates_tool_result_failure_from_artifact_report(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fail_tool_results(_store: GuardedWorkspaceStore) -> int:
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message="simulated",
            retryable=True,
        )

    monkeypatch.setattr(
        cleanup_module,
        "_prune_stale_tool_results",
        fail_tool_results,
    )
    monkeypatch.setattr(cleanup_module, "_report_artifact_sessions", lambda _store: 2)

    result = cleanup_module.cleanup_workspace_artifacts(tmp_path)

    assert result.tool_results_removed == 0
    assert result.artifact_sessions_found == 2


@windows_only("junctioned tool-results root quarantine")
def test_cleanup_quarantines_junctioned_tool_results_root(tmp_path: Path) -> None:
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    sentinel = outside / "keep.txt"
    sentinel.write_text("keep", encoding="utf-8")
    jenny = tmp_path / ".jenny"
    jenny.mkdir()
    junction = jenny / "tool-results"
    make_dir_link(junction, outside)

    result = cleanup_module.cleanup_workspace_artifacts(tmp_path)

    assert result.tool_results_removed == 0
    assert sentinel.read_text(encoding="utf-8") == "keep"
    assert not junction.exists()
    quarantined = [
        entry for entry in (jenny / "quarantine").iterdir() if "tool-results" in entry.name
    ]
    assert len(quarantined) == 1
    os.rmdir(quarantined[0])


@windows_only("junction child quarantine")
def test_cleanup_quarantines_junction_child_without_deleting_target(tmp_path: Path) -> None:
    results = tmp_path / ".jenny" / "tool-results"
    results.mkdir(parents=True)
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    sentinel = outside / "keep.txt"
    sentinel.write_text("keep", encoding="utf-8")
    junction = results / "old-job"
    make_dir_link(junction, outside)

    cleanup_module.cleanup_workspace_artifacts(tmp_path)

    assert sentinel.read_text(encoding="utf-8") == "keep"
    assert not junction.exists()
    quarantined = [
        entry for entry in (tmp_path / ".jenny" / "quarantine").iterdir()
        if "old-job" in entry.name
    ]
    assert len(quarantined) == 1
    os.rmdir(quarantined[0])


def test_start_workspace_cleanup_runs_one_sweep_at_a_time() -> None:
    """A config refresh during a sweep (initialize re-sent) starts no second sweep."""
    release = threading.Event()
    calls: list[object] = []

    def slow_cleanup(root: object) -> None:
        calls.append(root)
        release.wait(timeout=5)

    with mock.patch.object(cleanup_module, "cleanup_workspace_artifacts", side_effect=slow_cleanup):
        first = cleanup_module.start_workspace_cleanup(Path("/dummy/a"))
        second = cleanup_module.start_workspace_cleanup(Path("/dummy/b"))
        release.set()
        assert first is not None
        first.join(timeout=5)
    assert second is None
    assert calls == [Path("/dummy/a")]
    assert cleanup_module.start_workspace_cleanup(None) is None


def test_cleanup_prunes_old_scratch_entries_and_keeps_new(tmp_path: Path) -> None:
    scratch = tmp_path / ".jenny" / "scratch"
    scratch.mkdir(parents=True)
    old_file = scratch / "old.txt"
    old_file.write_text("stale", encoding="utf-8")
    old_dir = scratch / "old-dir"
    old_dir.mkdir()
    (old_dir / "inner.txt").write_text("inner", encoding="utf-8")
    fresh_file = scratch / "fresh.txt"
    fresh_file.write_text("keep", encoding="utf-8")

    old_time = time.time() - cleanup_module.SCRATCH_MAX_AGE_SECONDS - 3600
    os.utime(old_file, (old_time, old_time))
    os.utime(old_dir, (old_time, old_time))

    result = cleanup_module.cleanup_workspace_artifacts(tmp_path)

    assert result.scratch_removed == 2
    assert not old_file.exists()
    assert not old_dir.exists()
    assert fresh_file.read_text(encoding="utf-8") == "keep"


def test_cleanup_evicts_oldest_scratch_entries_first_above_size_cap(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    scratch = tmp_path / ".jenny" / "scratch"
    scratch.mkdir(parents=True)
    now = time.time()
    oldest = scratch / "oldest.bin"
    middle = scratch / "middle.bin"
    newest = scratch / "newest.bin"
    oldest.write_bytes(b"a" * 60)
    middle.write_bytes(b"b" * 60)
    newest.write_bytes(b"c" * 60)
    os.utime(oldest, (now - 300, now - 300))
    os.utime(middle, (now - 200, now - 200))
    os.utime(newest, (now - 100, now - 100))

    monkeypatch.setattr(cleanup_module, "SCRATCH_MAX_TOTAL_BYTES", 100)

    result = cleanup_module.cleanup_workspace_artifacts(tmp_path)

    assert result.scratch_removed == 2
    assert not oldest.exists()
    assert not middle.exists()
    assert newest.exists()


def test_cleanup_never_touches_old_files_in_backups(tmp_path: Path) -> None:
    backups = tmp_path / ".jenny" / "backups"
    backups.mkdir(parents=True)
    old_backup = backups / "snapshot.bak"
    old_backup.write_text("important backup", encoding="utf-8")
    old_time = time.time() - cleanup_module.SCRATCH_MAX_AGE_SECONDS - 3600
    os.utime(old_backup, (old_time, old_time))

    result = cleanup_module.cleanup_workspace_artifacts(tmp_path)

    assert result.scratch_removed == 0
    assert old_backup.read_text(encoding="utf-8") == "important backup"


@windows_only("junctioned scratch root quarantine")
def test_cleanup_quarantines_junctioned_scratch_root_without_following(tmp_path: Path) -> None:
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    sentinel = outside / "keep.txt"
    sentinel.write_text("keep", encoding="utf-8")
    old_time = time.time() - cleanup_module.SCRATCH_MAX_AGE_SECONDS - 3600
    os.utime(sentinel, (old_time, old_time))
    jenny = tmp_path / ".jenny"
    jenny.mkdir()
    junction = jenny / "scratch"
    make_dir_link(junction, outside)

    result = cleanup_module.cleanup_workspace_artifacts(tmp_path)

    assert result.scratch_removed == 0
    assert sentinel.read_text(encoding="utf-8") == "keep"
    assert not junction.exists()
    quarantined = [
        entry for entry in (jenny / "quarantine").iterdir() if "scratch" in entry.name
    ]
    assert len(quarantined) == 1
    os.rmdir(quarantined[0])


def test_cleanup_does_not_age_evict_scratch_entry_with_zero_mtime(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    scratch = tmp_path / ".jenny" / "scratch"
    scratch.mkdir(parents=True)
    target = scratch / "hosted-fresh.txt"
    target.write_text("fresh", encoding="utf-8")

    real_list = GuardedWorkspaceStore.list_entries

    def _zero_mtime_list(self: GuardedWorkspaceStore, parent: object, **kwargs: object) -> tuple:
        entries = real_list(self, parent, **kwargs)
        if getattr(parent, "kind", None) is not None and parent.kind.value == "scratch":
            return tuple(
                type(entry)(
                    ref=entry.ref,
                    name=entry.name,
                    is_directory=entry.is_directory,
                    size_bytes=entry.size_bytes,
                    mtime_ns=0,
                )
                for entry in entries
            )
        return entries

    monkeypatch.setattr(GuardedWorkspaceStore, "list_entries", _zero_mtime_list)

    result = cleanup_module.cleanup_workspace_artifacts(tmp_path)

    assert result.scratch_removed == 0
    assert target.read_text(encoding="utf-8") == "fresh"
