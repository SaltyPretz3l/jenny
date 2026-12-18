"""Row 214 S1: the Python reader of the one sensitive-path list.

The fixture is shared with ``tests/sensitive-paths.test.js`` so the sidecar and
the Electron services agree on every case.
"""

# new-test-file: new surface, sidecar/ai/tools/sensitive_paths.py.
from __future__ import annotations

import fnmatch
import json
from pathlib import Path
from typing import Any

import pytest

from sidecar.ai.tools import sensitive_paths
from sidecar.ai.tools.sensitive_paths import (
    SensitivePathMatcher,
    is_sensitive_basename,
    is_sensitive_basename_broad,
    is_sensitive_directory_name,
    is_sensitive_profile_directory_name,
    load_sensitive_path_matcher,
)

_TESTS = Path(__file__).resolve().parents[3]
_FIXTURE: dict[str, Any] = json.loads(
    (_TESTS / "fixtures" / "sensitive-path-cases.json").read_text(encoding="utf-8")
)
_LIST: dict[str, Any] = json.loads(
    (_TESTS.parent / "services" / "tools" / "sensitive-paths.json").read_text(encoding="utf-8")
)


def test_the_source_checkout_resolves_the_shared_list() -> None:
    assert sensitive_paths.sensitive_paths_path() == (
        _TESTS.parent / "services" / "tools" / "sensitive-paths.json"
    )


def test_the_fixture_covers_every_entry_of_every_list() -> None:
    assert len(_FIXTURE["basenames"]) >= 40
    names = {str(entry["name"]).lower() for entry in _FIXTURE["basenames"]}
    directories = {str(entry["directory"]).lower() for entry in _FIXTURE["directories"]}
    assert set(_LIST["directory_names"]) | set(_LIST["profile_directory_names"]) <= directories
    assert set(_LIST["exact_names"]) | set(_LIST["allowed_exact_names"]) <= names
    for glob in [*_LIST["basename_globs"], *_LIST["broad_basename_globs"]]:
        assert any(fnmatch.fnmatchcase(name, glob) for name in names), glob


@pytest.mark.parametrize("entry", _FIXTURE["basenames"], ids=lambda entry: repr(entry["name"]))
def test_basenames_match_the_fixture(entry: dict[str, Any]) -> None:
    assert is_sensitive_basename(entry["name"]) is entry["core"]
    assert is_sensitive_basename_broad(entry["name"]) is entry["broad"]


@pytest.mark.parametrize(
    "entry", _FIXTURE["directories"], ids=lambda entry: repr(entry["directory"])
)
def test_directory_names_match_the_fixture(entry: dict[str, Any]) -> None:
    assert is_sensitive_directory_name(entry["directory"]) is entry["sensitive"]
    assert is_sensitive_profile_directory_name(entry["directory"]) is entry["profile"]


def test_odd_input_never_raises() -> None:
    odd: tuple[object, ...] = (None, 0, 1, True, {}, [], [".env"], b".env", "")
    for value in odd:
        assert is_sensitive_basename(value) is False
        assert is_sensitive_basename_broad(value) is False
        assert is_sensitive_directory_name(value) is False
        assert is_sensitive_profile_directory_name(value) is False
    assert is_sensitive_basename("a" * 200_000 + ".pem") is True
    assert is_sensitive_basename_broad("a" * 200_000 + ".txt") is False
    assert is_sensitive_basename(".env\0.txt") is True
    assert is_sensitive_basename("notes\0.txt") is False
    assert is_sensitive_basename(".env\n") is True


def _matcher_for(tmp_path: Path, content: object) -> SensitivePathMatcher:
    target = tmp_path / "sensitive-paths.json"
    if content is not None:
        target.write_text(
            content if isinstance(content, str) else json.dumps(content), encoding="utf-8"
        )
    return load_sensitive_path_matcher(target)


def _assert_fails_closed(matcher: SensitivePathMatcher) -> None:
    for name in ("notes.txt", "src", "README.md", " "):
        assert matcher.is_sensitive_directory_name(name) is True, name
        assert matcher.is_sensitive_profile_directory_name(name) is True, name
        assert matcher.is_sensitive_basename(name) is True, name
        assert matcher.is_sensitive_basename_broad(name) is True, name
    for value in ("", None, 7):
        assert matcher.is_sensitive_basename(value) is False
        assert matcher.is_sensitive_directory_name(value) is False


def test_a_valid_temporary_list_is_read_through_the_seam(tmp_path: Path) -> None:
    matcher = _matcher_for(tmp_path, {**_LIST, "exact_names": ["only-this"]})
    assert matcher.is_sensitive_basename("ONLY-THIS") is True
    assert matcher.is_sensitive_basename(".env") is True
    assert matcher.is_sensitive_basename(".pgpass") is False
    assert matcher.is_sensitive_basename("notes.txt") is False


def test_a_bom_prefixed_list_is_read_like_node_require(tmp_path: Path) -> None:
    target = tmp_path / "sensitive-paths.json"
    target.write_bytes(b"\xef\xbb\xbf" + json.dumps(_LIST).encode("utf-8"))
    assert load_sensitive_path_matcher(target).is_sensitive_basename("notes.txt") is False


def test_a_missing_list_fails_closed(tmp_path: Path) -> None:
    _assert_fails_closed(_matcher_for(tmp_path, None))


@pytest.mark.parametrize("version", [2, "1", True, 1.5, None])
def test_a_list_with_the_wrong_version_fails_closed(tmp_path: Path, version: object) -> None:
    _assert_fails_closed(_matcher_for(tmp_path, {**_LIST, "version": version}))


def test_a_list_without_a_version_fails_closed(tmp_path: Path) -> None:
    unversioned = {key: value for key, value in _LIST.items() if key != "version"}
    _assert_fails_closed(_matcher_for(tmp_path, unversioned))


@pytest.mark.parametrize(
    "override",
    [
        {"exact_names": ".env"},
        {"basename_globs": None},
        {"directory_names": [".ssh", ""]},
        {"directory_names": [".SSH"]},
        {"exact_names": [".\uff45\uff4e\uff56"]},
        {"exact_names": [".env", 3]},
        {"basename_globs": ["id_rsa?"]},
        {"broad_basename_globs": ["[s]ecret"]},
        {"directory_names": []},
        {"exact_names": []},
        {"basename_globs": []},
    ],
)
def test_a_list_that_is_not_an_array_of_lower_case_names_fails_closed(
    tmp_path: Path, override: dict[str, object]
) -> None:
    _assert_fails_closed(_matcher_for(tmp_path, {**_LIST, **override}))


def test_the_optional_lists_may_be_empty(tmp_path: Path) -> None:
    empty: dict[str, object] = {
        "profile_directory_names": [],
        "broad_basename_globs": [],
        "allowed_exact_names": [],
    }
    matcher = _matcher_for(tmp_path, {**_LIST, **empty})
    assert matcher.is_sensitive_basename("notes.txt") is False
    assert matcher.is_sensitive_basename_broad("my-secret.txt") is False
    assert matcher.is_sensitive_basename_broad(".env") is True
    assert matcher.is_sensitive_basename(".env.example") is True
    assert matcher.is_sensitive_profile_directory_name(".config") is False
    assert matcher.is_sensitive_profile_directory_name(".ssh") is True


def test_a_missing_list_key_fails_closed(tmp_path: Path) -> None:
    partial = {key: value for key, value in _LIST.items() if key != "broad_basename_globs"}
    _assert_fails_closed(_matcher_for(tmp_path, partial))


@pytest.mark.parametrize("content", ["{ not json", "[]", "null", "\ud800"])
def test_an_unreadable_or_non_json_list_fails_closed(tmp_path: Path, content: str) -> None:
    target = tmp_path / "sensitive-paths.json"
    target.write_bytes(content.encode("utf-8", "surrogatepass"))
    _assert_fails_closed(load_sensitive_path_matcher(target))


def test_a_directory_in_place_of_the_list_fails_closed(tmp_path: Path) -> None:
    _assert_fails_closed(load_sensitive_path_matcher(tmp_path))


# Row 214 S3/Q7: the path rule for refusing a read and hiding a write's diff.
@pytest.mark.parametrize("entry", _FIXTURE["file_paths"], ids=lambda entry: repr(entry["path"]))
def test_file_paths_match_the_fixture(entry: dict[str, Any]) -> None:
    assert sensitive_paths.is_sensitive_file_path(entry["path"]) is entry["sensitive"]


def test_file_path_rule_takes_parts_and_never_raises() -> None:
    assert sensitive_paths.is_sensitive_file_parts(["src", ".env"]) is True
    assert sensitive_paths.is_sensitive_file_parts([".env", "lib", "site.py"]) is False
    assert sensitive_paths.is_sensitive_file_parts([]) is False
    assert sensitive_paths.is_sensitive_file_parts(["", ".", ".."]) is False
    for value in (None, 7, [".env"], b".env"):
        assert sensitive_paths.is_sensitive_file_path(value) is False


def test_a_failed_read_of_the_shipped_list_warns_once_and_is_retried(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    target = tmp_path / "sensitive-paths.json"
    monkeypatch.setattr(sensitive_paths, "sensitive_paths_path", lambda: target)
    default = sensitive_paths._DefaultMatcher()
    now = [100.0]
    with caplog.at_level("WARNING", logger=sensitive_paths.__name__):
        assert default.get(lambda: now[0]).is_sensitive_basename("notes.txt") is True
        target.write_text(json.dumps(_LIST), encoding="utf-8")
        now[0] += sensitive_paths.RELOAD_SECONDS - 1
        assert default.get(lambda: now[0]).is_sensitive_basename("notes.txt") is True
        now[0] += 2
        assert default.get(lambda: now[0]).is_sensitive_basename("notes.txt") is False
        target.unlink()
        now[0] += sensitive_paths.RELOAD_SECONDS * 10
        assert default.get(lambda: now[0]).is_sensitive_basename("notes.txt") is False
    assert len([r for r in caplog.records if "sensitive path list" in r.getMessage()]) == 1
