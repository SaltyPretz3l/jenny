"""Validate the locale catalogs.

The app reads `locales/<tag>.json` directly (row 263 retired the generated
`<tag>.catalog.js` copies). The per-commit run checks that no script copy is back
and that every translation present is well-formed; a key a language does not have yet falls
back to English and is only counted. `--strict` is the public-release gate:
every language covers every English key and English has not moved since the
last translation pass (`scripts/i18n/translation-pass.js`).
"""
from __future__ import annotations

import argparse
import json
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LOCALES = ROOT / "locales"
# Validator warnings the translation pass repays; summarized, not listed.
_PENDING_SUFFIXES = (": missing English key", ": unknown key", ": stale translation")
MARKER = ROOT / "scripts" / "i18n" / "translation-sync.json"


def _run(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["node", *args],
        cwd=ROOT,
        check=False,
        capture_output=True,
        text=True,
    )


def _base_english(directory: Path) -> Path | None:
    """The English catalog of the last translation pass, or None when git cannot supply it.

    With it the validator can tell a translation that English has since moved
    away from (the pass's work) from one that is wrong; without it both fail.
    """
    try:
        commit = json.loads(MARKER.read_text(encoding="utf-8"))["englishCommit"]
    except (OSError, ValueError, KeyError):
        return None
    blob = subprocess.run(
        ["git", "show", f"{commit}:locales/en.json"], cwd=ROOT, check=False, capture_output=True
    )
    if blob.returncode != 0:
        return None
    target = directory / "base-en.json"
    target.write_bytes(blob.stdout)
    return target


def _print_validation(validation: subprocess.CompletedProcess[str]) -> None:
    pending = 0
    languages: set[str] = set()
    if validation.stdout:
        print(validation.stdout, end="")
    for line in validation.stderr.splitlines():
        if line.startswith("WARN: ") and line.endswith(_PENDING_SUFFIXES):
            pending += 1
            languages.add(line[len("WARN: "):].split(":", 1)[0])
        else:
            print(line)
    if pending:
        print(
            f"NOTE: {pending} key(s) across {len(languages)} language(s) await the translation "
            "pass (English is shown until then); see docs/i18n/README.md"
        )


def _non_catalog_files() -> list[str]:
    """Anything in locales/ but the JSON catalogs: the app ships one copy of each locale."""
    return [
        f"locales/{item.name} is not a JSON catalog; locales/ holds only <tag>.json"
        for item in sorted(LOCALES.iterdir())
        if item.suffix != ".json"
    ]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--strict",
        action="store_true",
        help="Public-release gate: fail on any untranslated, stale or leftover key.",
    )
    args = parser.parse_args(argv)

    failures: list[str] = _non_catalog_files()
    with tempfile.TemporaryDirectory(prefix="jenny-i18n-catalogs-") as temporary:
        if args.strict:
            mode = ["--strict"]
        else:
            base = _base_english(Path(temporary))
            mode = ["--base-english", str(base)] if base else []
        validation = _run("scripts/i18n/validate-catalogs.js", *mode)
        _print_validation(validation)
        if validation.returncode != 0:
            failures.append("catalog validation failed")

    if args.strict:
        sync = _run("scripts/i18n/translation-pass.js", "check")
        print(sync.stdout, end="")
        print(sync.stderr, end="")
        if sync.returncode != 0:
            failures.append("English changed since the last translation pass")

    if failures:
        print("FAIL: i18n catalogs")
        for failure in failures:
            print(f"  - {failure}")
        return 1
    print("PASS: i18n catalogs are valid")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
