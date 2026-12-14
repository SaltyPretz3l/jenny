"""Fail if raw HTML primitives are used outside renderer/inventory."""
from __future__ import annotations

import re
from collections import defaultdict
from collections.abc import Iterable
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
RENDERER = ROOT / "renderer"
INVENTORY = RENDERER / "inventory"
TAG_RE = re.compile(r"<(button|input|select)(?=[\s/>]|$)", flags=re.IGNORECASE)
CREATE_ELEMENT_RE = re.compile(
    r"\bcreateElement\(\s*['\"](button|input|select)['\"]", flags=re.IGNORECASE
)
HTML_SUFFIXES = {".tsx", ".jsx", ".html"}
JS_SUFFIXES = {".js", ".mjs"}
LEGACY_RAW_PRIMITIVE_ALLOWLIST = {
    # Active root-shell legacy debt. Self-tightening: count == cap passes, count < cap
    # fails so removed raw primitives cannot leave stale headroom behind. Moves down only.
    "index.html": {"html_tag": 33},
}
EXCLUDED_TOP_LEVEL_DIRS = {
    ".git",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    "archive",
    "artifacts",
    "build",
    "dist",
    "node_modules",
    "repomix",
    "tests",
    "vendor",
}

def repo_relative(path: Path) -> str:
    return path.relative_to(ROOT).as_posix()


def is_excluded(path: Path) -> bool:
    try:
        relative = path.relative_to(ROOT)
    except ValueError:
        return True
    if not relative.parts:
        return True
    return relative.parts[0] in EXCLUDED_TOP_LEVEL_DIRS


def iter_scan_files() -> Iterable[Path]:
    seen: set[Path] = set()
    roots = [
        ROOT / "index.html",
        ROOT / "mermaid-frame.html",
    ]
    roots.extend(ROOT.glob("renderer*.js"))
    if RENDERER.exists():
        roots.extend(RENDERER.rglob("*"))

    for file_path in roots:
        if file_path in seen or not file_path.is_file():
            continue
        seen.add(file_path)
        if is_excluded(file_path):
            continue
        if INVENTORY in file_path.parents:
            continue
        if file_path.suffix not in HTML_SUFFIXES | JS_SUFFIXES:
            continue
        yield file_path


def collect_occurrences() -> dict[tuple[str, str], list[str]]:
    occurrences: dict[tuple[str, str], list[str]] = defaultdict(list)
    for file_path in iter_scan_files():
        relative_path = repo_relative(file_path)
        text = file_path.read_text(encoding="utf-8")
        patterns = [("html_tag", TAG_RE)]
        if file_path.suffix in JS_SUFFIXES:
            patterns.append(("create_element", CREATE_ELEMENT_RE))
        for kind, pattern in patterns:
            for match in pattern.finditer(text):
                lineno = text.count("\n", 0, match.start()) + 1
                occurrences[(relative_path, kind)].append(f"{relative_path}:{lineno}")
    return occurrences


def allowed_count(relative_path: str, kind: str) -> int:
    entry = LEGACY_RAW_PRIMITIVE_ALLOWLIST.get(relative_path, {})
    try:
        return max(0, int(entry.get(kind, 0)))
    except (TypeError, ValueError):
        return 0


def find_violations() -> list[str]:
    occurrences = collect_occurrences()
    violations: list[str] = []
    for (relative_path, kind), locations in sorted(occurrences.items()):
        allowed = allowed_count(relative_path, kind)
        if len(locations) <= allowed:
            continue
        suffix = ""
        if allowed:
            suffix = f" (allowed legacy {kind}: {allowed})"
        violations.extend(f"{location} [{kind}]{suffix}" for location in locations[allowed:])
    for relative_path, allowances in sorted(LEGACY_RAW_PRIMITIVE_ALLOWLIST.items()):
        for kind, cap in sorted(allowances.items()):
            actual = len(occurrences.get((relative_path, kind), ()))
            if cap > actual:
                violations.append(
                    f"{relative_path} [{kind}]: allowlist cap {cap} exceeds actual count "
                    f"{actual}; lower LEGACY_RAW_PRIMITIVE_ALLOWLIST (or remove entry at 0)"
                )
    return violations


def main() -> int:
    violations = find_violations()

    if violations:
        print("FAIL: raw HTML primitives found outside renderer/inventory")
        for item in violations:
            print(f"  - {item}")
        return 1

    print("PASS: no new raw HTML primitives outside inventory")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
