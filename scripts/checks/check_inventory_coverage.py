#!/usr/bin/env python3
"""Check that every tracked source file has exactly one owning inventory.

It also runs the catalog generator's --check, so a stale docs/inventory/catalogs/
file fails the same gate (pass --skip-catalogs to run the coverage part alone).

Each file under docs/inventory/ (and docs/inventory/ui-ux/) ends with a
"## File coverage" section. Backticked tokens there claim files:

- an exact tracked path claims that file, anywhere in the section;
- a token ending in "/" claims every tracked file under that folder, and a
  token with "*" or "{a,b}" is a glob claim, but only as the first token of a
  list item ("- `services/foo/` ..."). Folder and glob tokens in prose
  ("from top-level `services/`") are not claims, so a new folder is never
  owned by a passing mention. A folder or glob claim that matches no tracked
  file fails as stale.

A line that names "owned elsewhere" or "owned by" is a pointer, not a claim.

Ownership: an explicit path claim beats folder and glob claims; among folder
and glob claims the most specific (longest literal prefix) wins. The check
fails when a file has no owner, when two inventories claim it at the same
precedence, or when an explicit path claim names a file that is not tracked.
The design-system inventory is the stylesheet and primitive registry, so it
may co-list a file that one other inventory owns.

Out of scope: docs/**, root-level Markdown, and the files in EXEMPT.

Usage: python scripts/checks/check_inventory_coverage.py [--root PATH] [--skip-catalogs]
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path

INVENTORY_DIRS = ("docs/inventory", "docs/inventory/ui-ux")
CATALOG_GENERATOR = "scripts/docs/generate-inventory-catalogs.js"
REGISTRY_INVENTORY = "ui-ux/design-system.md"
EXEMPT = frozenset({"LICENSE", "NOTICE", ".gitignore", ".gitattributes"})
POINTER_MARKERS = ("owned elsewhere", "owned by")
SECTION_RE = re.compile(r"^## File coverage[ \t]*$(.*?)(?=^## |\Z)", re.M | re.S)
TOKEN_RE = re.compile(r"`([^`\n]+)`")
LIST_ITEM_LEAD_RE = re.compile(r"^\s*[-*]\s+`([^`\n]+)`")
BROAD_TOKEN_RE = re.compile(r"[*?{]")


@dataclass
class Claims:
    explicit: dict[str, set[str]] = field(default_factory=lambda: defaultdict(set))
    # file -> {inventory: specificity}
    broad: dict[str, dict[str, int]] = field(default_factory=lambda: defaultdict(dict))
    stale: list[tuple[str, str]] = field(default_factory=list)
    stale_broad: list[tuple[str, str]] = field(default_factory=list)
    missing_section: list[str] = field(default_factory=list)


def in_scope(path: str) -> bool:
    if path.startswith("docs/") or path in EXEMPT:
        return False
    return not ("/" not in path and path.endswith(".md"))


def glob_to_regex(pattern: str) -> re.Pattern[str]:
    out = []
    i = 0
    while i < len(pattern):
        ch = pattern[i]
        if pattern.startswith("**/", i):
            out.append("(?:.*/)?")
            i += 3
            continue
        if pattern.startswith("**", i):
            out.append(".*")
            i += 2
            continue
        if ch == "*":
            out.append("[^/]*")
        elif ch == "?":
            out.append("[^/]")
        elif ch == "{":
            end = pattern.index("}", i)
            out.append("(?:" + "|".join(re.escape(p) for p in pattern[i + 1:end].split(",")) + ")")
            i = end + 1
            continue
        else:
            out.append(re.escape(ch))
        i += 1
    return re.compile("^" + "".join(out) + "$")


def literal_prefix(pattern: str) -> int:
    match = re.search(r"[*?{]", pattern)
    return len(pattern) if match is None else match.start()


def inventory_files(root: Path) -> list[Path]:
    found: list[Path] = []
    for rel in INVENTORY_DIRS:
        folder = root / rel
        if folder.is_dir():
            found.extend(sorted(p for p in folder.glob("*.md") if p.name != "README.md"))
    return found


def collect_claims(root: Path, tracked: list[str]) -> Claims:
    claims = Claims()
    tracked_set = set(tracked)
    base = root / "docs/inventory"
    for path in inventory_files(root):
        name = path.relative_to(base).as_posix()
        match = SECTION_RE.search(path.read_text(encoding="utf-8"))
        if match is None:
            claims.missing_section.append(name)
            continue
        for line in match.group(1).splitlines():
            if any(marker in line.lower() for marker in POINTER_MARKERS):
                continue
            lead = LIST_ITEM_LEAD_RE.match(line)
            lead_token = lead.group(1).strip() if lead else None
            for token in (t.strip() for t in TOKEN_RE.findall(line)):
                if token in tracked_set or token == lead_token or not _is_broad(token):
                    _claim_token(claims, name, token, tracked, tracked_set)
    return claims


def _is_broad(token: str) -> bool:
    return token.endswith("/") or BROAD_TOKEN_RE.search(token) is not None


def _claim_token(claims: Claims, name: str, token: str, tracked: list[str], tracked_set: set[str]) -> None:
    if token in tracked_set:
        claims.explicit[token].add(name)
    elif BROAD_TOKEN_RE.search(token):
        regex = glob_to_regex(token)
        weight = literal_prefix(token)
        matched = [path for path in tracked if regex.match(path)]
        for path in matched:
            _add_broad(claims, path, name, weight)
        if not matched:
            claims.stale_broad.append((name, token))
    elif token.endswith("/"):
        matched = [path for path in tracked if path.startswith(token)]
        for path in matched:
            _add_broad(claims, path, name, len(token))
        if not matched:
            claims.stale_broad.append((name, token))
    elif "/" in token and " " not in token and re.search(r"\.[A-Za-z0-9]+$", token):
        claims.stale.append((name, token))


def _add_broad(claims: Claims, path: str, name: str, weight: int) -> None:
    current = claims.broad[path].get(name, -1)
    claims.broad[path][name] = max(current, weight)


def owners_of(path: str, claims: Claims) -> list[str]:
    explicit = sorted(claims.explicit.get(path, ()))
    if explicit:
        if len(explicit) > 1 and REGISTRY_INVENTORY in explicit:
            explicit.remove(REGISTRY_INVENTORY)
        return explicit
    broad = claims.broad.get(path)
    if not broad:
        return []
    best = max(broad.values())
    winners = sorted(n for n, w in broad.items() if w == best)
    if len(winners) > 1 and REGISTRY_INVENTORY in winners:
        winners.remove(REGISTRY_INVENTORY)
    return winners


def check(root: Path, tracked: list[str]) -> list[str]:
    claims = collect_claims(root, tracked)
    problems = [f"{name}: no '## File coverage' section" for name in claims.missing_section]
    problems += [f"{name}: names `{token}`, which is not a tracked file" for name, token in claims.stale]
    problems += [
        f"{name}: claims `{token}`, which matches no tracked file"
        for name, token in claims.stale_broad
    ]
    for path in tracked:
        if not in_scope(path):
            continue
        owners = owners_of(path, claims)
        if not owners:
            problems.append(f"{path}: no inventory owns it")
        elif len(owners) > 1:
            problems.append(f"{path}: owned by {', '.join(owners)}")
    return problems


def tracked_files(root: Path) -> list[str]:
    out = subprocess.run(
        ["git", "ls-files"], cwd=root, capture_output=True, text=True, encoding="utf-8", check=True
    ).stdout
    return [line for line in out.splitlines() if line]


def catalog_problems(root: Path, runner=subprocess.run) -> list[str]:
    """Runs the catalog generator's --check; returns its complaint lines on failure."""
    result = runner(
        ["node", CATALOG_GENERATOR, "--check"],
        cwd=root, capture_output=True, text=True, encoding="utf-8", check=False,
    )
    if result.returncode == 0:
        return []
    lines = [line for line in f"{result.stdout}\n{result.stderr}".splitlines() if line.strip()]
    return [f"catalogs: {line}" for line in lines] or [f"catalogs: --check exited {result.returncode}"]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--skip-catalogs", action="store_true")
    args = parser.parse_args(argv)
    problems = check(args.root, tracked_files(args.root))
    if not args.skip_catalogs:
        problems += catalog_problems(args.root)
    if problems:
        sys.stderr.write(f"inventory coverage: {len(problems)} problem(s)\n")
        for problem in problems:
            sys.stderr.write(f"  {problem}\n")
        return 1
    sys.stdout.write("inventory coverage: PASS\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
