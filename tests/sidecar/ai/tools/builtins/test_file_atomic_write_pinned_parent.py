"""Atomic writes must create and clean up temporary files under a validated parent."""

from __future__ import annotations

import os
import stat
from pathlib import Path

import pytest

from sidecar.ai.error_codes import CMP_TOOL_IO_FAILED
from sidecar.ai.tools.builtins import file_atomic_write as atomic
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.workspace import WorkspaceGuard
from tests.sidecar._platform_skips import make_dir_link, posix_only


def _swap_parent(parent: Path, moved: Path, outside: Path) -> None:
    os.rename(parent, moved)
    make_dir_link(parent, outside)


def _assert_creation_swap_rejected(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root = tmp_path / "workspace"
    parent = root / "parent"
    parent.mkdir(parents=True)
    target = parent / "file.txt"
    target.write_bytes(b"original")
    moved = root / "parent_moved"
    outside = tmp_path / "outside"
    outside.mkdir()

    def swap(path: Path) -> None:
        assert path == target
        _swap_parent(parent, moved, outside)

    monkeypatch.setattr(atomic, "_before_temp_create", swap)
    with pytest.raises(ToolExecutionFailure) as excinfo:
        atomic.write_bytes_atomic(
            target, b"private workspace content", workspace=WorkspaceGuard(str(root)),
        )

    assert excinfo.value.code == CMP_TOOL_IO_FAILED
    assert [(p.name, p.read_bytes()) for p in outside.iterdir()] == []
    assert sorted(p.name for p in moved.iterdir()) == ["file.txt"]
    assert (moved / "file.txt").read_bytes() == b"original"


def test_parent_swap_before_temp_create(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # make_dir_link swaps in a junction on Windows and a directory symlink elsewhere.
    _assert_creation_swap_rejected(tmp_path, monkeypatch)


def test_replace_failure_removes_own_temp(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    target = tmp_path / "file.txt"
    target.write_bytes(b"original")
    def fail_replace(*args, **kwargs) -> None:
        temps = list(tmp_path.glob(".file.txt.*.tmp"))
        assert len(temps) == 1
        assert temps[0].read_bytes() == b"replacement"
        raise OSError("injected replace failure")

    monkeypatch.setattr(atomic.os, "replace", fail_replace)
    # The capability check reads os.rename, so patching os.replace keeps the
    # pinned branch selected on POSIX; the fake accepts its dir_fd keywords.
    with pytest.raises(ToolExecutionFailure, match="failed to write file: injected replace failure"):
        atomic.write_bytes_atomic(target, b"replacement")
    assert target.read_bytes() == b"original"
    assert sorted(p.name for p in tmp_path.iterdir()) == ["file.txt"]


def test_honest_write_has_no_temp(tmp_path: Path) -> None:
    target = tmp_path / "file.txt"
    target.write_bytes(b"original")
    assert atomic.write_bytes_atomic(
        target, b"replacement", workspace=WorkspaceGuard(str(tmp_path)),
    ) is None
    assert target.read_bytes() == b"replacement"
    assert sorted(p.name for p in tmp_path.iterdir()) == ["file.txt"]


def test_directory_fsync_failure_is_swallowed(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[int] = []

    def failing_fsync(fd: int) -> None:
        calls.append(fd)
        raise OSError("injected directory fsync failure")

    monkeypatch.setattr(atomic.os, "fsync", failing_fsync)
    atomic._fsync_directory_best_effort(12345)
    assert calls == [12345]


@posix_only("pinned directory handles need POSIX dir_fd")
def test_pinned_parent_is_fsynced_after_replace_and_failure_keeps_the_write(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    target = tmp_path / "file.txt"
    target.write_bytes(b"original")
    real_fsync = os.fsync
    directory_syncs: list[int] = []

    def fsync(fd: int) -> None:
        if stat.S_ISDIR(os.fstat(fd).st_mode):
            directory_syncs.append(fd)
            raise OSError("injected directory fsync failure")
        real_fsync(fd)

    monkeypatch.setattr(atomic.os, "fsync", fsync)
    assert atomic.write_bytes_atomic(target, b"replacement") is None
    assert len(directory_syncs) == 1, "the parent directory is fsynced once after the rename"
    assert target.read_bytes() == b"replacement"
    assert sorted(p.name for p in tmp_path.iterdir()) == ["file.txt"]


@posix_only("pinned directory handles need POSIX dir_fd")
def test_parent_swap_before_replace_cleans_pinned_temp(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = tmp_path / "workspace"
    parent = root / "parent"
    parent.mkdir(parents=True)
    target = parent / "file.txt"
    target.write_bytes(b"original")
    moved = root / "parent_moved"
    outside = tmp_path / "outside"
    outside.mkdir()

    def swap(path: Path) -> None:
        assert path == target
        assert len(list(parent.glob(".file.txt.*.tmp"))) == 1
        _swap_parent(parent, moved, outside)

    monkeypatch.setattr(atomic, "_before_atomic_replace", swap)
    with pytest.raises(ToolExecutionFailure, match="atomic write path identity changed"):
        atomic.write_bytes_atomic(target, b"replacement", workspace=WorkspaceGuard(str(root)))
    assert list(outside.iterdir()) == []
    assert sorted(p.name for p in moved.iterdir()) == ["file.txt"]
    assert (moved / "file.txt").read_bytes() == b"original"


@posix_only("file mode bits")
def test_a_new_file_follows_the_umask_and_a_replacement_keeps_its_mode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    new, private = tmp_path / "new.txt", tmp_path / "private.txt"
    private.write_bytes(b"old")
    os.chmod(private, 0o640)
    temp_modes: list[int] = []
    monkeypatch.setattr(atomic.os, "chmod", lambda *args, _chmod=os.chmod, **kwargs: (
        temp_modes.append(stat.S_IMODE(next(tmp_path.glob(".private.txt.*.tmp")).stat().st_mode)),
        _chmod(*args, **kwargs),
    ))
    previous = os.umask(0o022)
    try:
        atomic.write_bytes_atomic(new, b"content")
        atomic.write_bytes_atomic(private, b"content")
    finally:
        os.umask(previous)

    assert stat.S_IMODE(new.stat().st_mode) == 0o644
    assert stat.S_IMODE(private.stat().st_mode) == 0o640
    assert temp_modes == [0o600]  # the replacement was private until the old mode went on
