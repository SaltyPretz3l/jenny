"""Remove build caches and opt-in local clutter in a cross-platform way."""
from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TOP_LEVEL_DIR_NAMES = {"build", "dist", "out"}
CACHE_DIR_NAMES = {"__pycache__", ".pytest_cache", ".ruff_cache", ".mypy_cache"}
ROOT_CLUTTER_DIR_NAMES = {"%SystemDrive%"}
ROOT_CLUTTER_FILE_GLOBS = ("tmp-*.log", "repomix*.log")
LOCAL_MODEL_FILE_GLOBS = ("*.gguf",)
# Verified local clutter removed only under explicit --prune-caches (row 235 S8).
PRUNE_CACHE_DIR_NAMES = (
    "Projectsjenny",
    ".audit-runtime-home",
    "coverage",
    "llama_server_extract",
)
PRUNE_CACHE_DIR_GLOBS = (".pytest-tmp-*",)
PRUNE_CACHE_FILE_NAMES = ("coverage.json", "debug.log")
ORPHAN_REMOTE_DIR = Path("remote")
ORPHAN_REMOTE_NODE_MODULES = Path("remote") / "relay" / "node_modules"
# Paths that --prune-caches (and every other mode) must never touch.
HARD_DENY_TOP_LEVEL = frozenset({".jenny", ".git", "CLAUDE.local.md"})
SKIP_SUBTREES = {
    ".git",
    ".venv",
    ".claude",
    ".jenny",
    ".tmp",
    "archive",
    "artifacts",
    "llama_server_extract",
    "node_modules",
    "repomix",
    "vendor",
}


def _repo_relative(path: Path) -> str:
    return path.relative_to(ROOT).as_posix()


def _assert_safe_target(path: Path) -> None:
    resolved_root = ROOT.resolve()
    resolved_path = path.resolve()
    if resolved_path == resolved_root or resolved_root not in resolved_path.parents:
        raise RuntimeError(f"refusing cleanup target outside workspace: {path}")
    rel = resolved_path.relative_to(resolved_root)
    if rel.parts and rel.parts[0] in HARD_DENY_TOP_LEVEL:
        raise RuntimeError(f"refusing protected cleanup target: {rel.as_posix()}")


def _tracked_rel_paths() -> set[str]:
    """Return POSIX relative paths tracked by git in ROOT, or empty set outside git."""
    if not (ROOT / ".git").exists():
        return set()
    try:
        proc = subprocess.run(
            ["git", "-C", str(ROOT), "ls-files", "-z"],
            capture_output=True,
            check=True,
        )
    except (OSError, subprocess.CalledProcessError):
        return set()
    return {name for name in proc.stdout.decode("utf-8", "replace").split("\0") if name}


def _touches_tracked(path: Path, tracked: set[str]) -> bool:
    if not tracked:
        return False
    rel = _repo_relative(path)
    if rel in tracked:
        return True
    prefix = f"{rel}/"
    return any(item.startswith(prefix) for item in tracked)


def _is_under_skipped_subtree(path: Path) -> bool:
    return any(part in SKIP_SUBTREES for part in path.relative_to(ROOT).parts)


def _orphan_remote_targets(tracked: set[str]) -> list[Path]:
    """Return orphaned remote/relay/node_modules (and empty parents) iff remote/ has no other files."""
    remote_root = ROOT / ORPHAN_REMOTE_DIR
    node_modules = ROOT / ORPHAN_REMOTE_NODE_MODULES
    if not node_modules.is_dir():
        return []
    if _touches_tracked(remote_root, tracked):
        return []
    resolved_nm = node_modules.resolve()
    for item in remote_root.rglob("*"):
        if item.is_dir():
            continue
        resolved_item = item.resolve()
        if resolved_item != resolved_nm and resolved_nm not in resolved_item.parents:
            # A real source or config file exists under remote/: leave remote/ alone.
            return []
    return [node_modules]


def _cleanup_targets(
    *,
    include_root_clutter: bool = False,
    include_local_models: bool = False,
    prune_caches: bool = False,
) -> list[Path]:
    targets = [ROOT / name for name in TOP_LEVEL_DIR_NAMES if (ROOT / name).is_dir()]
    for path in ROOT.rglob("*"):
        if not path.is_dir() or path.name not in CACHE_DIR_NAMES:
            continue
        if _is_under_skipped_subtree(path):
            continue
        targets.append(path)

    if include_root_clutter:
        targets.extend(ROOT / name for name in ROOT_CLUTTER_DIR_NAMES if (ROOT / name).is_dir())
        for pattern in ROOT_CLUTTER_FILE_GLOBS:
            targets.extend(path for path in ROOT.glob(pattern) if path.is_file())

    if include_local_models:
        for pattern in LOCAL_MODEL_FILE_GLOBS:
            targets.extend(path for path in ROOT.glob(pattern) if path.is_file())

    if prune_caches:
        tracked = _tracked_rel_paths()
        candidates: list[Path] = []
        candidates.extend(ROOT / name for name in PRUNE_CACHE_DIR_NAMES if (ROOT / name).is_dir())
        for pattern in PRUNE_CACHE_DIR_GLOBS:
            candidates.extend(path for path in ROOT.glob(pattern) if path.is_dir())
        candidates.extend(ROOT / name for name in PRUNE_CACHE_FILE_NAMES if (ROOT / name).is_file())
        candidates.extend(_orphan_remote_targets(tracked))
        for candidate in candidates:
            rel_parts = candidate.relative_to(ROOT).parts
            if rel_parts and rel_parts[0] in HARD_DENY_TOP_LEVEL:
                continue
            if _touches_tracked(candidate, tracked):
                continue
            targets.append(candidate)

    for path in targets:
        _assert_safe_target(path)
    return sorted(set(targets), key=lambda candidate: len(candidate.parts), reverse=True)


def _prune_empty_orphan_remote_parents() -> None:
    """Remove remote/relay/ and remote/ only when completely empty after pruning node_modules."""
    for rel in (ORPHAN_REMOTE_DIR / "relay", ORPHAN_REMOTE_DIR):
        directory = ROOT / rel
        if directory.is_dir() and not any(directory.iterdir()):
            directory.rmdir()


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="print cleanup targets without removing them",
    )
    parser.add_argument(
        "--include-root-clutter",
        action="store_true",
        help="include ignored top-level clutter such as %SystemDrive%, tmp-*.log, and repomix*.log",
    )
    parser.add_argument(
        "--include-local-models",
        action="store_true",
        help="include top-level local model files such as *.gguf",
    )
    parser.add_argument(
        "--prune-caches",
        action="store_true",
        help="remove opt-in local caches/clutter (Projectsjenny, orphaned remote/relay/node_modules, .pytest-tmp-*, .audit-runtime-home, coverage, llama_server_extract, debug.log); never touches .jenny/, CLAUDE.local.md, or tracked paths",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args([] if argv is None else argv)
    targets = _cleanup_targets(
        include_root_clutter=args.include_root_clutter,
        include_local_models=args.include_local_models,
        prune_caches=args.prune_caches,
    )

    if args.dry_run:
        print(f"PASS: clean dry-run ({len(targets)} targets)")
        for path in targets:
            print(f"  - {_repo_relative(path)}")
        return 0

    removed = 0
    failures = 0
    for path in targets:
        try:
            if path.is_dir():
                shutil.rmtree(path)
            elif path.is_file():
                path.unlink(missing_ok=True)
        except OSError as error:
            failures += 1
            print(f"FAIL: could not remove {_repo_relative(path)}: {error}")
            continue
        if path.exists():
            failures += 1
            print(f"FAIL: cleanup target remains: {_repo_relative(path)}")
        else:
            removed += 1
    if args.prune_caches and failures == 0:
        _prune_empty_orphan_remote_parents()
    if failures:
        print(f"FAIL: clean incomplete ({removed} targets removed, {failures} failed)")
        return 1
    print(f"PASS: clean complete ({removed} targets removed)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
