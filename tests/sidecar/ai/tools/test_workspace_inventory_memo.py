from __future__ import annotations

import os
from pathlib import Path

from sidecar.ai.tools.workspace_inventory_memo import (
    OversizedInventoryMemo,
    git_index_fingerprint,
)


def _repo(tmp_path: Path) -> Path:
    (tmp_path / ".git").mkdir(parents=True)
    (tmp_path / ".git" / "index").write_bytes(b"DIRC" + b"\0" * 8)
    return tmp_path


def test_the_index_of_a_repository_and_of_a_linked_worktree_is_found(tmp_path: Path) -> None:
    repo = _repo(tmp_path / "main")
    nested = repo / "src" / "pkg"
    nested.mkdir(parents=True)
    fingerprint = git_index_fingerprint(nested)
    assert fingerprint is not None
    assert fingerprint[0] == os.path.normcase(str(repo / ".git" / "index"))

    worktree_git = repo / ".git" / "worktrees" / "wt"
    worktree_git.mkdir(parents=True)
    (worktree_git / "index").write_bytes(b"DIRC")
    worktree = tmp_path / "wt"
    worktree.mkdir()
    (worktree / ".git").write_text(f"gitdir: {worktree_git}\n", encoding="utf-8")
    assert git_index_fingerprint(worktree)[0] == os.path.normcase(str(worktree_git / "index"))

    (worktree / ".git").write_text("not a gitdir line\n", encoding="utf-8")
    assert git_index_fingerprint(worktree) is None


def test_a_remembered_reason_lasts_while_the_index_is_unchanged(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    clock = [100.0]
    memo = OversizedInventoryMemo(clock=lambda: clock[0], ttl_seconds=600.0)
    assert memo.recall(repo) is None

    memo.remember(repo, "output_truncated")
    assert memo.recall(repo) == "output_truncated"

    (repo / ".git" / "index").write_bytes(b"DIRC" + b"\0" * 64)  # git add, commit, checkout...
    assert memo.recall(repo) is None, "a changed index asks git again"

    memo.remember(repo, "path_budget")
    clock[0] += 600.0
    assert memo.recall(repo) is None, "an expired entry asks git again (a changed .gitignore)"


def test_a_root_without_a_readable_index_is_never_remembered(tmp_path: Path) -> None:
    (tmp_path / ".git").mkdir()  # no index file yet
    memo = OversizedInventoryMemo()
    memo.remember(tmp_path, "output_truncated")
    assert memo.recall(tmp_path) is None


def test_the_memo_is_bounded(tmp_path: Path) -> None:
    memo = OversizedInventoryMemo(fingerprint=lambda _root: ("index", 1, 1), max_roots=2)
    roots = [tmp_path / name for name in ("a", "b", "c")]
    for root in roots:
        memo.remember(root, "path_budget")
    assert memo.recall(roots[0]) is None, "the oldest root is dropped"
    assert memo.recall(roots[1]) == "path_budget"
    assert memo.recall(roots[2]) == "path_budget"
