"""Validate complexity/method limits are wired in pyproject.toml.

`max-public-methods` feeds ruff's PLR0904, which is preview-only and therefore not
enforced by the stable `ruff check` gate (run_ci.py `lint_py`); this script only pins
that the configured limit stays at 15.
"""
from __future__ import annotations

import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PYPROJECT = ROOT / "pyproject.toml"


EXPECTED = {
    "tool.ruff.lint.mccabe.max-complexity": 12,
    "tool.ruff.lint.pylint.max-statements": 50,
    "tool.ruff.lint.pylint.max-branches": 12,
    "tool.ruff.lint.pylint.max-public-methods": 15,
}


# Function-size rules whose escapes are ratcheted by check_complexity_ratchets.py; a global
# ignore would switch them off everywhere without moving that count.
REQUIRED_SELECT = ("C90", "PL")
# Same set and prefix rule as COMPLEXITY_ESCAPE_CODES / _covered_escape_codes in
# check_complexity_ratchets.py; keep the two in step.
FUNCTION_SIZE_CODES = frozenset({"C901", "PLR0912", "PLR0915"})


def get_nested(config: dict, dotted_key: str):
    current = config
    for key in dotted_key.split("."):
        if not isinstance(current, dict) or key not in current:
            return None
        current = current[key]
    return current


def main() -> int:
    config = tomllib.loads(PYPROJECT.read_text(encoding="utf-8"))
    violations: list[str] = []

    for dotted_key, expected_value in EXPECTED.items():
        actual = get_nested(config, dotted_key)
        if actual != expected_value:
            violations.append(f"{dotted_key}: expected {expected_value}, got {actual!r}")

    lint = get_nested(config, "tool.ruff.lint") or {}
    selected = set(lint.get("select", [])) | set(lint.get("extend-select", []))
    for family in REQUIRED_SELECT:
        if family not in selected:
            violations.append(f"tool.ruff.lint.select: {family} must stay selected")
    ignored = set(lint.get("ignore", [])) | set(lint.get("extend-ignore", []))
    for code in sorted(ignored):
        covered = sorted(
            target for target in FUNCTION_SIZE_CODES if code == "ALL" or target.startswith(code)
        )
        if covered:
            violations.append(
                f"tool.ruff.lint.ignore: {code} switches off {', '.join(covered)} globally; a "
                "per-file entry counts against python_complexity_escapes "
                "(check_complexity_ratchets.py)"
            )

    if violations:
        print("FAIL: complexity contract is not fully configured")
        for item in violations:
            print(f"  - {item}")
        return 1

    print("NOT ENFORCED: public-method limit (PLR0904); complexity configuration validated")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
