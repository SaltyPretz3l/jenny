"""Fail if shared/ imports runtime-specific layers or Node/Electron modules,
or if backend layers (services/, server/, cli/) import renderer/.

Enforces the JS layer boundary (Row 235 W3.6a / W4.3):

- ``shared/`` may only import sibling modules under ``shared/``; it must never
  import ``renderer/``, ``services/``, ``server/``, ``cli/``, ``electron``, or
  Node-only built-ins.
- ``services/``, ``server/``, and ``cli/`` must never import ``renderer/``.
  Cross-runtime utilities belong in ``shared/``.
"""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SHARED_DIR = ROOT / "shared"
BACKEND_DIRS = (ROOT / "services", ROOT / "server", ROOT / "cli")
JS_SUFFIXES = {".js", ".mjs", ".cjs"}

RE_JS_IMPORT = re.compile(
    r"(?:require\s*\(\s*|import\s*\(\s*|(?:import|export)\s+(?:[^;\n]*?\s+from\s+)?)"
    r"(?P<quote>['\"])(?P<ref>[^'\"]+)(?P=quote)"
)

FORBIDDEN_TOP_DIRS = {"renderer", "services", "server", "cli", "build", "scripts", "sidecar"}
FORBIDDEN_BARE_MODULES = {
    "electron",
    "assert",
    "buffer",
    "child_process",
    "cluster",
    "crypto",
    "dgram",
    "dns",
    "fs",
    "http",
    "http2",
    "https",
    "inspector",
    "module",
    "net",
    "os",
    "path",
    "perf_hooks",
    "process",
    "readline",
    "stream",
    "tls",
    "tty",
    "util",
    "v8",
    "vm",
    "worker_threads",
    "zlib",
}


def _strip_comments(source: str) -> str:
    # Remove /* ... */ and // ... comments while preserving line counts.
    def _blank_block(match: re.Match[str]) -> str:
        return "\n" * match.group(0).count("\n")

    without_blocks = re.sub(r"/\*[\s\S]*?\*/", _blank_block, source)
    return re.sub(r"(^|[^:\\])//[^\n]*", r"\1", without_blocks)


def _check_shared_file(file_path: Path) -> list[str]:
    violations: list[str] = []
    rel = file_path.relative_to(ROOT).as_posix()
    try:
        raw = file_path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as error:
        return [f"{rel}: cannot read file: {error}"]
    cleaned = _strip_comments(raw)
    for line_no, line in enumerate(cleaned.splitlines(), start=1):
        for match in RE_JS_IMPORT.finditer(line):
            ref = match.group("ref").strip()
            if not ref:
                continue
            if ref.startswith("node:"):
                violations.append(f"{rel}:{line_no}: forbidden Node built-in import '{ref}'")
                continue
            bare = ref.split("/", 1)[0]
            if not ref.startswith(".") and not ref.startswith("/"):
                if bare in FORBIDDEN_BARE_MODULES or bare in FORBIDDEN_TOP_DIRS:
                    violations.append(f"{rel}:{line_no}: forbidden runtime import '{ref}'")
                continue
            target = (
                (ROOT / ref.lstrip("/")).resolve()
                if ref.startswith("/")
                else (file_path.parent / ref).resolve()
            )
            try:
                target_rel = target.relative_to(ROOT)
            except ValueError:
                violations.append(f"{rel}:{line_no}: import escapes repository root '{ref}'")
                continue
            top = target_rel.parts[0] if target_rel.parts else ""
            if top != "shared":
                target_str = target_rel.as_posix()
                violations.append(
                    f"{rel}:{line_no}: shared/ must not import outside shared/ "
                    f"('{ref}' -> '{target_str}')"
                )
    return violations


def _check_backend_file(file_path: Path) -> list[str]:
    violations: list[str] = []
    rel = file_path.relative_to(ROOT).as_posix()
    try:
        raw = file_path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as error:
        return [f"{rel}: cannot read file: {error}"]
    cleaned = _strip_comments(raw)
    for line_no, line in enumerate(cleaned.splitlines(), start=1):
        for match in RE_JS_IMPORT.finditer(line):
            ref = match.group("ref").strip()
            if not ref:
                continue
            if not ref.startswith(".") and not ref.startswith("/"):
                if ref == "renderer" or ref.startswith("renderer/"):
                    violations.append(f"{rel}:{line_no}: backend layer must not import renderer/ ('{ref}')")
                continue
            target = (
                (ROOT / ref.lstrip("/")).resolve()
                if ref.startswith("/")
                else (file_path.parent / ref).resolve()
            )
            try:
                target_rel = target.relative_to(ROOT)
            except ValueError:
                continue
            top = target_rel.parts[0] if target_rel.parts else ""
            if top == "renderer":
                target_str = target_rel.as_posix()
                violations.append(
                    f"{rel}:{line_no}: backend layer must not import renderer/ "
                    f"('{ref}' -> '{target_str}')"
                )
    return violations


def main() -> int:
    violations: list[str] = []
    if SHARED_DIR.is_dir():
        for file_path in sorted(SHARED_DIR.rglob("*")):
            if file_path.is_file() and file_path.suffix in JS_SUFFIXES:
                violations.extend(_check_shared_file(file_path))
    for backend_dir in BACKEND_DIRS:
        if backend_dir.is_dir():
            for file_path in sorted(backend_dir.rglob("*")):
                if file_path.is_file() and file_path.suffix in JS_SUFFIXES:
                    violations.extend(_check_backend_file(file_path))

    if violations:
        print("FAIL: JS layer boundary violated")
        for item in violations:
            print(f"  - {item}")
        return 1

    print("PASS: JS layer boundary check")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
