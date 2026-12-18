"""The one list of credential-like names kept away from models (row 214 S1).

The data lives in ``services/tools/sensitive-paths.json``, which the Electron
services read through ``services/tools/sensitive-paths.js``; the shared fixture
``tests/fixtures/sensitive-path-cases.json`` holds both readers to the same
answers. This module only reads that file by path.

Two basename tiers: the core tier refuses attachments; the broad tier (core plus
``*credentials*`` and ``*secret*``) only hides a change review's contents. A
missing, unreadable or wrongly shaped list fails closed: every non-empty name is
sensitive. A failed read of the shipped list is logged once and tried again
after ``RELOAD_SECONDS``, so one locked read does not refuse every file until a
restart.
"""

from __future__ import annotations

import fnmatch
import json
import logging
import re
import sys
import time
import unicodedata
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path

logger = logging.getLogger(__name__)

# How long a failed read of the shipped list stands before it is tried again.
RELOAD_SECONDS = 30.0

_LIST_KEYS = (
    "directory_names",
    "profile_directory_names",
    "exact_names",
    "allowed_exact_names",
    "basename_globs",
    "broad_basename_globs",
)
# A well-formed list with nothing in one of these would mark nothing sensitive, so it is refused.
_REQUIRED_KEYS = ("directory_names", "exact_names", "basename_globs")
# ``*`` is the only wildcard; ``?`` and brackets would differ from the JavaScript reader.
_UNSUPPORTED_GLOB_CHARS = frozenset("?[]")


@dataclass(frozen=True)
class SensitivePathList:
    directory_names: frozenset[str]
    profile_directory_names: frozenset[str]
    exact_names: frozenset[str]
    allowed_exact_names: frozenset[str]
    core: re.Pattern[str]
    broad: re.Pattern[str]


def sensitive_paths_path() -> Path:
    bundled_root = getattr(sys, "_MEIPASS", None)
    if bundled_root:
        return Path(bundled_root) / "services" / "tools" / "sensitive-paths.json"
    return Path(__file__).resolve().parents[3] / "services" / "tools" / "sensitive-paths.json"


def _is_list_of_names(value: object) -> bool:
    return isinstance(value, list) and all(
        isinstance(entry, str)
        and entry != ""
        and entry == _fold_name(entry)
        and not _UNSUPPORTED_GLOB_CHARS.intersection(entry)
        for entry in value
    )


def parse_sensitive_path_list(payload: object) -> SensitivePathList | None:
    """The list, or ``None`` when the payload is not a version 1 list of lower-case names."""
    if not isinstance(payload, dict):
        return None
    version = payload.get("version")
    # JSON 1 and 1.0 are the same number to the JavaScript reader; a boolean is not.
    if isinstance(version, bool) or not isinstance(version, int | float) or version != 1:
        return None
    if not all(_is_list_of_names(payload.get(key)) for key in _LIST_KEYS):
        return None
    if not all(payload[key] for key in _REQUIRED_KEYS):
        return None
    core_globs = list(payload["basename_globs"])
    return SensitivePathList(
        directory_names=frozenset(payload["directory_names"]),
        profile_directory_names=frozenset(
            [*payload["directory_names"], *payload["profile_directory_names"]]
        ),
        exact_names=frozenset(payload["exact_names"]),
        allowed_exact_names=frozenset(payload["allowed_exact_names"]),
        core=_compile(core_globs),
        broad=_compile([*core_globs, *payload["broad_basename_globs"]]),
    )


def _fold_name(name: str) -> str:
    """The spelling the sandbox compares (NFKC, upper, lower): ``.\u017fsh`` is ``.ssh``."""
    return unicodedata.normalize("NFKC", name).upper().lower()


def _name_forms(name: object) -> tuple[str, ...]:
    """The spellings to test: the lower-cased name, plus its fold when that differs.

    The fold only adds matches. Alone it could drop one: ``id_rsa`` plus a combining
    accent folds to ``id_rs\u00e1`` and would stop matching ``id_rsa*``.
    """
    if not isinstance(name, str) or not name:
        return ()
    lowered = name.lower()
    if name.isascii():  # the fold of plain ASCII is its lower case
        return (lowered,)
    folded = _fold_name(name)
    return (lowered,) if folded == lowered else (lowered, folded)


def _compile(globs: list[str]) -> re.Pattern[str]:
    """One pattern for a tier: the same answers as ``fnmatchcase`` on each glob, in one match."""
    return re.compile("|".join(fnmatch.translate(glob) for glob in globs))


@dataclass(frozen=True)
class SensitivePathMatcher:
    """The three checks over one list; ``names=None`` is the fail-closed matcher."""

    names: SensitivePathList | None

    def _check(self, name: object, test: Callable[[SensitivePathList, str], bool]) -> bool:
        forms = _name_forms(name)
        if not forms:
            return False
        names = self.names
        return names is None or any(test(names, form) for form in forms)

    def is_sensitive_directory_name(self, name: object) -> bool:
        return self._check(name, lambda names, lowered: lowered in names.directory_names)

    def is_sensitive_profile_directory_name(self, name: object) -> bool:
        """Also the folders sensitive only in a path on the owner's machine (``.config``)."""
        return self._check(name, lambda names, lowered: lowered in names.profile_directory_names)

    def is_sensitive_basename(self, name: object) -> bool:
        return self._check(name, _is_core)

    def is_sensitive_basename_broad(self, name: object) -> bool:
        return self._check(
            name,
            lambda names, lowered: (
                lowered not in names.allowed_exact_names
                and (lowered in names.exact_names or names.broad.match(lowered) is not None)
            ),
        )


def _is_core(names: SensitivePathList, lowered: str) -> bool:
    if lowered in names.allowed_exact_names:
        return False
    return lowered in names.exact_names or names.core.match(lowered) is not None


def load_sensitive_path_matcher(path: Path) -> SensitivePathMatcher:
    """A matcher over the list at ``path``; the test seam for the fail-closed cases."""
    try:
        # utf-8-sig: Node's require strips a byte-order mark, so both readers accept one.
        payload = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError, RecursionError):
        return SensitivePathMatcher(names=None)
    return SensitivePathMatcher(names=parse_sensitive_path_list(payload))


class _DefaultMatcher:
    """The shipped list, read once; a failed read fails closed and is retried later."""

    def __init__(self) -> None:
        self._matcher: SensitivePathMatcher | None = None
        self._retry_at = 0.0
        self._warned = False

    def get(self, clock: Callable[[], float] = time.monotonic) -> SensitivePathMatcher:
        current = self._matcher
        if current is not None and (current.names is not None or clock() < self._retry_at):
            return current
        matcher = load_sensitive_path_matcher(sensitive_paths_path())
        if matcher.names is None:
            self._retry_at = clock() + RELOAD_SECONDS
            if not self._warned:
                self._warned = True
                logger.warning(
                    "sensitive path list could not be read; every name is treated as "
                    "sensitive until it loads"
                )
        self._matcher = matcher
        return matcher


_DEFAULT = _DefaultMatcher()


def _default_matcher() -> SensitivePathMatcher:
    return _DEFAULT.get()


def is_sensitive_directory_name(name: object) -> bool:
    return _default_matcher().is_sensitive_directory_name(name)


def is_sensitive_profile_directory_name(name: object) -> bool:
    return _default_matcher().is_sensitive_profile_directory_name(name)


def is_sensitive_basename(name: object) -> bool:
    return _default_matcher().is_sensitive_basename(name)


def is_sensitive_basename_broad(name: object) -> bool:
    return _default_matcher().is_sensitive_basename_broad(name)


def _folded_part(part: str) -> str:
    """The name Windows opens for ``part``: no ``:stream`` suffix, trailing dots or spaces."""
    return part.split(":", 1)[0].rstrip(". ")


# Exact credential basenames refused in external/knowledge roots without sweeping in
# broad *secret* / *credentials* globs (JB-091 / JB-118; matches attachment-service.js).
_EXTERNAL_CREDENTIAL_BASENAMES = frozenset({"auth.json", "cookies"})


def is_sensitive_file_parts(parts: Iterable[str], *, external: bool = False) -> bool:
    """Whether a file's workspace-relative path names a credential file (row 214 S3/Q7).

    The core tier on the last part, or a credential folder name on any part. A
    folder is never matched against the file globs, so a ``.env/`` virtual
    environment stays readable. This is the rule for refusing a read and for
    hiding a write's diff; the wider review rule stays in the change capture.
    """
    matcher = _default_matcher()
    names = [name for name in map(_folded_part, parts) if name and name != "."]
    if not names:
        return False
    if external:
        last_forms = _name_forms(names[-1])
        return (
            matcher.is_sensitive_basename(names[-1])
            or any(form in _EXTERNAL_CREDENTIAL_BASENAMES for form in last_forms)
            or any(map(matcher.is_sensitive_profile_directory_name, names))
        )
    return matcher.is_sensitive_basename(names[-1]) or any(
        map(matcher.is_sensitive_directory_name, names)
    )


def is_sensitive_file_path(path: object) -> bool:
    """``is_sensitive_file_parts`` for a ``/`` or ``\\`` separated relative path."""
    return isinstance(path, str) and is_sensitive_file_parts(re.split(r"[\\/]+", path))
