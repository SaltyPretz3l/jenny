"""Row 252: reads outside the project that a file access grant allows.

Checkpoint 1: ``read_file`` of the one file a file grant names. Checkpoint 2: ``read_file``,
``list_dir``, ``glob_files`` and ``grep_search`` inside a folder a folder grant names.
"""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path

import pytest

from sidecar.ai.error_codes import (
    CMP_TOOL_INVALID_PATH,
    CMP_TOOL_OUTSIDE_PROJECT_FILE,
    CMP_TOOL_OUTSIDE_WORKSPACE,
    CMP_TOOL_POLICY_DENIED,
)
from sidecar.ai.tools.builtins.filesystem import read_file_tool, write_file_tool
from sidecar.ai.tools.builtins.filesystem_external import LEFT_OUT_NOTE
from sidecar.ai.tools.builtins.filesystem_listing import list_dir_tool
from sidecar.ai.tools.builtins.glob_files import glob_files_tool
from sidecar.ai.tools.builtins.grep_search import grep_search_tool
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.external_read_grant import (
    OUTSIDE_PROJECT_MESSAGE,
    ExternalReadGrant,
    granted_external_folder,
    granted_external_path,
    is_same_or_within,
    scoped_external_read,
    split_external_read,
)
from sidecar.ai.tools.workspace import WorkspaceGuard


@pytest.fixture
def layout(tmp_path: Path) -> tuple[WorkspaceGuard, Path]:
    project = tmp_path / "project"
    project.mkdir()
    (project / "inside.txt").write_text("inside\n", encoding="utf-8")
    reference = tmp_path / "Reference"
    reference.mkdir()
    (reference / "guide.md").write_text("marker-7f3a\nsecond line\nthird line\n", encoding="utf-8")
    (reference / "sibling.md").write_text("sibling\n", encoding="utf-8")
    return WorkspaceGuard(str(project)), reference.resolve()


def _file(path: str | None) -> ExternalReadGrant | None:
    return ExternalReadGrant("file", path) if path else None


def _read(workspace: WorkspaceGuard, path: str, granted: str | None, **extra: object):
    with scoped_external_read(_file(granted)):
        return read_file_tool({"path": path, **extra}, workspace)


def test_granted_outside_file_is_read(layout: tuple[WorkspaceGuard, Path]) -> None:
    workspace, reference = layout
    target = str(reference / "guide.md")
    result = _read(workspace, target, target)
    assert result.success is True
    assert "marker-7f3a" in result.output


def test_granted_outside_file_pages_like_a_workspace_file(
    layout: tuple[WorkspaceGuard, Path],
) -> None:
    workspace, reference = layout
    target = str(reference / "guide.md")
    result = _read(workspace, target, target, offset=1, limit=1)
    assert "second line" in result.output
    assert "marker-7f3a" not in result.output


def test_outside_file_without_a_grant_gets_the_plain_refusal(
    layout: tuple[WorkspaceGuard, Path],
) -> None:
    workspace, reference = layout
    for path in (
        str(reference / "guide.md"), str(reference / "missing.md"),
        # Through an existing file, and under a folder that does not exist: still the same answer.
        str(reference / "guide.md" / "child.md"), str(reference / "nope" / "child.md"),
        *(["\\\\server\\share\\a.md"] if os.name == "nt" else []),
    ):
        with pytest.raises(ToolExecutionFailure) as caught:
            _read(workspace, path, None)
        # The same words whether or not the file exists.
        assert caught.value.code == CMP_TOOL_OUTSIDE_PROJECT_FILE
        assert caught.value.message == OUTSIDE_PROJECT_MESSAGE


def test_a_grant_opens_only_its_own_file(layout: tuple[WorkspaceGuard, Path]) -> None:
    workspace, reference = layout
    granted = str(reference / "guide.md")
    with pytest.raises(ToolExecutionFailure) as caught:
        _read(workspace, str(reference / "sibling.md"), granted)
    assert caught.value.message == OUTSIDE_PROJECT_MESSAGE
    with pytest.raises(ToolExecutionFailure):
        _read(workspace, str(reference), granted)


def test_a_grant_never_widens_writes(layout: tuple[WorkspaceGuard, Path]) -> None:
    workspace, reference = layout
    target = str(reference / "guide.md")
    with scoped_external_read(_file(target)), pytest.raises(ToolExecutionFailure) as caught:
        write_file_tool({"path": target, "content": "changed"}, workspace)
    assert caught.value.code == CMP_TOOL_OUTSIDE_WORKSPACE
    assert (reference / "guide.md").read_text(encoding="utf-8").startswith("marker-7f3a")


def test_workspace_reads_are_unchanged_while_a_grant_is_bound(
    layout: tuple[WorkspaceGuard, Path],
) -> None:
    workspace, reference = layout
    result = _read(workspace, "inside.txt", str(reference / "guide.md"))
    assert result.output.startswith("inside")


def test_a_credentials_file_stays_refused_even_with_a_grant(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    secret = tmp_path / "keys" / ".env"
    secret.parent.mkdir()
    secret.write_text("TOKEN=x\n", encoding="utf-8")
    target = str(secret.resolve())
    with pytest.raises(ToolExecutionFailure) as caught:
        _read(WorkspaceGuard(str(project)), target, target)
    assert caught.value.code == CMP_TOOL_POLICY_DENIED


def test_only_text_is_read_outside(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    image = tmp_path / "photo.png"
    image.write_bytes(b"\x89PNG\r\n\x1a\n")
    target = str(image.resolve())
    with pytest.raises(ToolExecutionFailure) as caught:
        _read(WorkspaceGuard(str(project)), target, target)
    assert caught.value.code == CMP_TOOL_INVALID_PATH


def test_a_link_at_the_granted_path_is_refused(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    real = tmp_path / "real.md"
    real.write_text("real\n", encoding="utf-8")
    link = tmp_path / "link.md"
    try:
        os.symlink(real, link)
    except OSError:
        pytest.skip("symlinks need privileges on this machine")
    target = str(link)
    with pytest.raises(ToolExecutionFailure) as caught:
        _read(WorkspaceGuard(str(project)), target, target)
    assert caught.value.message == OUTSIDE_PROJECT_MESSAGE


def test_grant_binding_and_envelope_split() -> None:
    granted = str(Path.cwd().anchor) + "Reference" + os.sep + "guide.md"
    with scoped_external_read(_file(granted)):
        assert granted_external_path(granted) == granted
        assert granted_external_path("guide.md") is None
        # A file grant is never a folder grant.
        assert granted_external_folder(granted) is None
    assert granted_external_path(granted) is None
    wire = {"version": 2, "kind": "file", "path": granted, "excluded": []}
    envelope = {"schema_version": 1, "external_read": wire}
    assert split_external_read(envelope, hosted=False) == (
        {"schema_version": 1}, ExternalReadGrant("file", granted),
    )
    with pytest.raises(ValueError, match="hosted"):
        split_external_read(envelope, hosted=True)
    for malformed in (
        {**wire, "path": "rel.md"}, {**wire, "kind": "drive"},
        {"version": 1, "kind": "file", "path": granted},  # the shape before exclusions
        {**wire, "excluded": ["rel.md"]}, {**wire, "excluded": None},
        {**wire, "excluded": [granted]},  # only a folder leaves anything out
    ):
        with pytest.raises(ValueError, match="malformed"):
            split_external_read({"external_read": malformed}, hosted=False)


@pytest.mark.skipif(os.name != "nt", reason="junctions are a Windows feature")
def test_a_junction_on_the_granted_path_is_refused(tmp_path: Path) -> None:
    import _winapi

    project = tmp_path / "project"
    project.mkdir()
    real_dir = tmp_path / "real"
    real_dir.mkdir()
    (real_dir / "guide.md").write_text("real\n", encoding="utf-8")
    junction = tmp_path / "junction"
    _winapi.CreateJunction(str(real_dir), str(junction))
    target = str(junction / "guide.md")
    with pytest.raises(ToolExecutionFailure) as caught:
        _read(WorkspaceGuard(str(project)), target, target)
    assert caught.value.message == OUTSIDE_PROJECT_MESSAGE


# --- Checkpoint 2: folders ---------------------------------------------------------------


@pytest.fixture
def folder_layout(tmp_path: Path) -> tuple[WorkspaceGuard, Path]:
    project = tmp_path / "project"
    project.mkdir()
    (project / "inside.txt").write_text("inside\n", encoding="utf-8")
    ref = tmp_path / "Ref"
    (ref / "notes").mkdir(parents=True)
    (ref / "guide.md").write_text("marker-folder\n", encoding="utf-8")
    (ref / "notes" / "deep.md").write_text("deep marker-folder\n", encoding="utf-8")
    (ref / ".env").write_text("TOKEN=marker-folder\n", encoding="utf-8")
    (ref / ".ssh").mkdir()
    (ref / ".ssh" / "id_rsa").write_text("marker-folder key\n", encoding="utf-8")
    sibling = tmp_path / "Reference"  # shares the folder's name as a prefix
    sibling.mkdir()
    (sibling / "other.md").write_text("marker-folder sibling\n", encoding="utf-8")
    return WorkspaceGuard(str(project)), ref.resolve()


def _in_folder(folder: Path | None, tool, arguments: dict[str, object], workspace: WorkspaceGuard):
    grant = ExternalReadGrant("folder", str(folder)) if folder is not None else None
    with scoped_external_read(grant):
        return tool(arguments, workspace)


def test_a_folder_grant_reads_files_inside_it(folder_layout: tuple[WorkspaceGuard, Path]) -> None:
    workspace, ref = folder_layout
    for target in (ref / "guide.md", ref / "notes" / "deep.md"):
        result = _in_folder(ref, read_file_tool, {"path": str(target)}, workspace)
        assert "marker-folder" in result.output


def test_a_folder_grant_matches_whole_components_only(
    folder_layout: tuple[WorkspaceGuard, Path],
) -> None:
    workspace, ref = folder_layout
    sibling = ref.parent / "Reference"
    for tool, arguments in (
        (read_file_tool, {"path": str(sibling / "other.md")}),
        (list_dir_tool, {"path": str(sibling)}),
        (glob_files_tool, {"path": str(sibling), "pattern": "*.md"}),
        (grep_search_tool, {"path": str(sibling), "pattern": "marker"}),
    ):
        with pytest.raises(ToolExecutionFailure) as caught:
            _in_folder(ref, tool, arguments, workspace)
        assert caught.value.message == OUTSIDE_PROJECT_MESSAGE


def test_listing_and_searching_outside_need_a_folder_grant(
    folder_layout: tuple[WorkspaceGuard, Path],
) -> None:
    workspace, ref = folder_layout
    for tool, arguments in (
        (list_dir_tool, {"path": str(ref)}),
        (glob_files_tool, {"path": str(ref), "pattern": "*.md"}),
        (grep_search_tool, {"path": str(ref), "pattern": "marker"}),
    ):
        with pytest.raises(ToolExecutionFailure) as caught:
            _in_folder(None, tool, arguments, workspace)
        assert caught.value.code == CMP_TOOL_OUTSIDE_PROJECT_FILE
        # A file grant inside the folder does not open a listing of it either.
        with scoped_external_read(_file(str(ref / "guide.md"))), pytest.raises(ToolExecutionFailure):
            tool(arguments, workspace)


def test_a_folder_listing_names_no_credentials_file(
    folder_layout: tuple[WorkspaceGuard, Path],
) -> None:
    workspace, ref = folder_layout
    result = _in_folder(ref, list_dir_tool, {"path": str(ref)}, workspace)
    assert "guide.md" in result.output
    assert "[D] notes" in result.output
    assert ".env" not in result.output
    assert ".ssh" not in result.output
    assert result.metadata["skipped_sensitive_files"] == 2
    assert str(ref) in result.output.splitlines()[0]


def test_folder_glob_and_grep_name_matches_and_leave_credentials_out(
    folder_layout: tuple[WorkspaceGuard, Path],
) -> None:
    workspace, ref = folder_layout
    globbed = _in_folder(ref, glob_files_tool, {"path": str(ref), "pattern": "**/*"}, workspace)
    assert (ref / "notes" / "deep.md").as_posix() in globbed.output
    assert ".env" not in globbed.output and "id_rsa" not in globbed.output
    found = _in_folder(ref, grep_search_tool, {"path": str(ref), "pattern": "marker-folder"}, workspace)
    assert "deep.md" in found.output
    assert "TOKEN=" not in found.output and "id_rsa" not in found.output and ".env" not in found.output
    assert "sibling" not in found.output
    assert ref.as_posix() in found.output.splitlines()[0]


def test_a_folder_grant_never_widens_writes(folder_layout: tuple[WorkspaceGuard, Path]) -> None:
    workspace, ref = folder_layout
    target = str(ref / "guide.md")
    with pytest.raises(ToolExecutionFailure) as caught:
        _in_folder(ref, write_file_tool, {"path": target, "content": "changed"}, workspace)
    assert caught.value.code == CMP_TOOL_OUTSIDE_WORKSPACE
    assert (ref / "guide.md").read_text(encoding="utf-8") == "marker-folder\n"


def test_a_folder_grant_refuses_credentials_and_non_text(
    folder_layout: tuple[WorkspaceGuard, Path],
) -> None:
    workspace, ref = folder_layout
    with pytest.raises(ToolExecutionFailure) as caught:
        _in_folder(ref, read_file_tool, {"path": str(ref / ".env")}, workspace)
    assert caught.value.code == CMP_TOOL_POLICY_DENIED
    (ref / "photo.png").write_bytes(b"\x89PNG\r\n\x1a\n")
    with pytest.raises(ToolExecutionFailure) as caught:
        _in_folder(ref, read_file_tool, {"path": str(ref / "photo.png")}, workspace)
    assert caught.value.code == CMP_TOOL_INVALID_PATH


def test_a_folder_that_is_a_credentials_folder_is_refused(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    keys = tmp_path / ".ssh"
    keys.mkdir()
    (keys / "notes.txt").write_text("x\n", encoding="utf-8")
    with pytest.raises(ToolExecutionFailure) as caught:
        _in_folder(keys.resolve(), list_dir_tool, {"path": str(keys.resolve())}, WorkspaceGuard(str(project)))
    assert caught.value.code == CMP_TOOL_POLICY_DENIED


def test_home_paths_are_expanded(
    folder_layout: tuple[WorkspaceGuard, Path], monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace, ref = folder_layout
    monkeypatch.setenv("USERPROFILE", str(ref.parent))
    monkeypatch.setenv("HOME", str(ref.parent))
    result = _in_folder(ref, read_file_tool, {"path": "~/Ref/guide.md"}, workspace)
    assert "marker-folder" in result.output
    # Without a grant, a home path is outside the project like any other.
    with pytest.raises(ToolExecutionFailure) as caught:
        _in_folder(None, read_file_tool, {"path": "~/Ref/guide.md"}, workspace)
    assert caught.value.code == CMP_TOOL_OUTSIDE_PROJECT_FILE


@pytest.mark.skipif(os.name != "nt", reason="junctions are a Windows feature")
def test_a_junction_out_of_the_folder_is_refused(folder_layout: tuple[WorkspaceGuard, Path]) -> None:
    import _winapi

    workspace, ref = folder_layout
    elsewhere = ref.parent / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "secret.md").write_text("marker-elsewhere\n", encoding="utf-8")
    _winapi.CreateJunction(str(elsewhere), str(ref / "door"))
    with pytest.raises(ToolExecutionFailure) as caught:
        _in_folder(ref, read_file_tool, {"path": str(ref / "door" / "secret.md")}, workspace)
    assert caught.value.code == CMP_TOOL_OUTSIDE_PROJECT_FILE
    found = _in_folder(ref, grep_search_tool, {"path": str(ref), "pattern": "marker-elsewhere"}, workspace)
    assert "secret.md" not in found.output
    # A junction swapped in for the granted folder itself.
    with pytest.raises(ToolExecutionFailure):
        _in_folder(ref / "door", list_dir_tool, {"path": str(ref / "door")}, workspace)


def test_a_cloud_file_that_is_only_online_is_not_read(
    folder_layout: tuple[WorkspaceGuard, Path], monkeypatch: pytest.MonkeyPatch,
) -> None:
    from sidecar.ai.tools.builtins import filesystem_external

    workspace, ref = folder_layout
    online = ref / "guide.md"
    monkeypatch.setattr(filesystem_external, "is_not_local", lambda path: Path(path) == online)
    with pytest.raises(ToolExecutionFailure) as caught:
        _in_folder(ref, read_file_tool, {"path": str(online)}, workspace)
    assert "not stored on this PC" in caught.value.message


_PATH_CASES = json.loads(
    (Path(__file__).parents[4] / "fixtures" / "file-access-path-cases.json").read_text(encoding="utf-8")
)["cases"]


@pytest.mark.parametrize(
    "case",
    [case for case in _PATH_CASES if case["platform"] == ("win32" if os.name == "nt" else "posix")],
    ids=lambda case: f"{case['path']} in {case['folder']}",
)
def test_folder_matching_agrees_with_the_shared_case_file(case: dict[str, object]) -> None:
    # tests/file-access-rules.test.js reads the same cases for Electron's matcher.
    assert is_same_or_within(str(case["path"]), str(case["folder"])) is case["inside"]


@pytest.mark.skipif(os.name != "nt", reason="junctions are a Windows feature")
def test_a_listing_through_an_alias_of_the_project_folder_still_works(tmp_path: Path) -> None:
    import _winapi

    project = tmp_path / "project"
    project.mkdir()
    (project / "inside.md").write_text("inside marker\n", encoding="utf-8")
    alias = tmp_path / "alias"
    _winapi.CreateJunction(str(project), str(alias))
    workspace = WorkspaceGuard(str(project))
    for tool, arguments in (
        (list_dir_tool, {"path": str(alias)}),
        (glob_files_tool, {"path": str(alias), "pattern": "*.md"}),
        (grep_search_tool, {"path": str(alias), "pattern": "marker"}),
    ):
        assert "inside" in _in_folder(None, tool, arguments, workspace).output


def test_external_policy_is_mandatory(folder_layout: tuple[WorkspaceGuard, Path], monkeypatch: pytest.MonkeyPatch) -> None:
    workspace, ref = folder_layout
    monkeypatch.setenv("JENNY_ENABLE_SENSITIVE_PATH_GUARD", "0")
    for name in (".config/gh/hosts.yml", ".git-credentials", "auth.json", "Cookies", ".env"):
        target = ref / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("marker-folder protected-value", encoding="utf-8")
        with pytest.raises(ToolExecutionFailure) as caught:
            _read(workspace, str(target), str(target))
        assert caught.value.code == CMP_TOOL_POLICY_DENIED
        with pytest.raises(ToolExecutionFailure):
            _in_folder(ref, read_file_tool, {"path": str(target)}, workspace)
    for tool, args in ((list_dir_tool, {}), (glob_files_tool, {"pattern": "**/*"}), (grep_search_tool, {"pattern": "marker-folder"})):
        result = _in_folder(ref, tool, {"path": str(ref), **args}, workspace)
        assert "guide.md" in result.output
        for hidden in (".config", "hosts.yml", ".git-credentials", "auth.json", "Cookies", ".env", "protected-value"):
            assert hidden not in result.output


@pytest.mark.parametrize("marker", ("profile-owner.json", "host-profile.json"))
def test_jb190_jenny_profile_markers_block_external_and_walk_reads(
    tmp_path: Path, marker: str
) -> None:
    project = tmp_path / "project"
    project.mkdir()
    portable = tmp_path / "portable-profile"
    nested = portable / "data"
    nested.mkdir(parents=True)
    (portable / marker).write_text('{"owner":"jenny"}', encoding="utf-8")
    sessions_db = nested / "sessions.db"
    sessions_db.write_text("sensitive-session-history", encoding="utf-8")
    workspace = WorkspaceGuard(str(project))

    # Single-file external read grant is refused when any ancestor carries a Jenny profile marker.
    with pytest.raises(ToolExecutionFailure) as caught:
        _read(workspace, str(sessions_db), str(sessions_db))
    assert caught.value.code == CMP_TOOL_POLICY_DENIED

    # Folder-grant read and walks omit the entire marked Jenny profile directory.
    with pytest.raises(ToolExecutionFailure) as folder_caught:
        _in_folder(tmp_path, read_file_tool, {"path": str(sessions_db)}, workspace)
    assert folder_caught.value.code == CMP_TOOL_POLICY_DENIED
    listed = _in_folder(tmp_path, list_dir_tool, {"path": str(tmp_path)}, workspace)
    assert "portable-profile" not in listed.output
    found = _in_folder(tmp_path, grep_search_tool, {"path": str(tmp_path), "pattern": "sensitive-session"}, workspace)
    assert "sensitive-session-history" not in found.output


# --- Items left out of an allowed folder (owner, 2026-12-23) -----------------------------


def _leaving_out(ref: Path, excluded: Path, tool, arguments: dict[str, object], workspace):
    grant = ExternalReadGrant("folder", str(ref), (str(excluded),))
    with scoped_external_read(grant):
        return tool(arguments, workspace)


@pytest.mark.parametrize("excluded_name", ["notes", "NOTES", "notes/deep.md"])
def test_a_left_out_item_is_refused_by_name_whether_or_not_it_exists(
    folder_layout: tuple[WorkspaceGuard, Path], excluded_name: str,
) -> None:
    workspace, ref = folder_layout
    excluded = ref / excluded_name
    targets = [ref / "notes" / "deep.md"]
    if excluded.suffix != ".md":
        targets.append(ref / "notes" / "never-existed.md")
    for target in targets:
        with pytest.raises(ToolExecutionFailure) as caught:
            _leaving_out(ref, excluded, read_file_tool, {"path": str(target)}, workspace)
        assert caught.value.code == CMP_TOOL_OUTSIDE_PROJECT_FILE
        assert caught.value.message == OUTSIDE_PROJECT_MESSAGE


def test_listing_and_searches_drop_left_out_items_without_naming_or_counting_them(
    folder_layout: tuple[WorkspaceGuard, Path],
) -> None:
    workspace, ref = folder_layout
    (ref / "other").mkdir()
    (ref / "other" / "plain.md").write_text("marker-folder\n", encoding="utf-8")
    calls = (
        (list_dir_tool, {"path": str(ref)}, "guide.md"),
        (glob_files_tool, {"path": str(ref), "pattern": "**/*.md"}, "guide.md"),
        (grep_search_tool, {"path": str(ref), "pattern": "marker-folder"}, "guide.md"),
        # The same general line in a subfolder that holds nothing left out: it points nowhere.
        (list_dir_tool, {"path": str(ref / "other")}, "plain.md"),
        # And in an empty result.
        (glob_files_tool, {"path": str(ref), "pattern": "*.nothing"}, "path:"),
    )
    for tool, arguments, kept in calls:
        plain = _in_folder(ref, tool, arguments, workspace)
        assert LEFT_OUT_NOTE not in plain.output
        result = _leaving_out(ref, ref / "notes", tool, arguments, workspace)
        assert kept in result.output
        assert "notes" not in result.output and "deep" not in result.output
        assert result.output.count(LEFT_OUT_NOTE) == 1
        assert result.metadata.get("skipped_sensitive_files", 0) == plain.metadata.get(
            "skipped_sensitive_files", 0
        )
    for tool, arguments in (
        (list_dir_tool, {"path": str(ref / "notes")}),
        (grep_search_tool, {"path": str(ref / "notes"), "pattern": "marker"}),
        (glob_files_tool, {"path": str(ref / "notes"), "pattern": "*.md"}),
    ):
        with pytest.raises(ToolExecutionFailure) as caught:
            _leaving_out(ref, ref / "notes", tool, arguments, workspace)
        assert caught.value.message == OUTSIDE_PROJECT_MESSAGE


@pytest.mark.skipif(os.name != "nt", reason="junctions are a Windows feature")
def test_a_junction_to_a_left_out_folder_opens_nothing(
    folder_layout: tuple[WorkspaceGuard, Path],
) -> None:
    import _winapi

    workspace, ref = folder_layout
    _winapi.CreateJunction(str(ref / "notes"), str(ref / "shortcut"))
    for name in ("deep.md", "never-existed.md"):  # one answer: it never shows which exist
        with pytest.raises(ToolExecutionFailure) as caught:
            _leaving_out(
                ref, ref / "notes", read_file_tool, {"path": str(ref / "shortcut" / name)}, workspace,
            )
        assert caught.value.message == OUTSIDE_PROJECT_MESSAGE
    found = _leaving_out(
        ref, ref / "notes", grep_search_tool, {"path": str(ref), "pattern": "marker-folder"}, workspace,
    )
    assert "deep.md" not in found.output
    with pytest.raises(ToolExecutionFailure) as caught:  # a glob's literal start, by real path
        _leaving_out(
            ref, ref / "notes", glob_files_tool, {"path": str(ref), "pattern": "shortcut/*"}, workspace,
        )
    assert caught.value.message == OUTSIDE_PROJECT_MESSAGE


def test_a_glob_pattern_into_a_left_out_folder_answers_like_an_outside_path(
    folder_layout: tuple[WorkspaceGuard, Path],
) -> None:
    workspace, ref = folder_layout
    grant = ExternalReadGrant("folder", str(ref), (str(ref / "notes"), str(ref / "never")))
    for pattern in (
        "../Reference/*", "notes/*", "NOTES/sub/*.md", "never/*", "guide.md, notes/*",
    ):
        with scoped_external_read(grant), pytest.raises(ToolExecutionFailure) as caught:
            glob_files_tool({"path": str(ref), "pattern": pattern}, workspace)
        assert (caught.value.code, caught.value.message) == (
            CMP_TOOL_OUTSIDE_PROJECT_FILE, OUTSIDE_PROJECT_MESSAGE,
        ), pattern


def test_searches_never_walk_or_count_what_was_left_out(
    folder_layout: tuple[WorkspaceGuard, Path], monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace, ref = folder_layout
    (ref / "notes" / "sub").mkdir()
    (ref / "notes" / "sub" / "more.md").write_text("marker-folder\n", encoding="utf-8")
    (ref / "private.md").write_text("marker-folder\n", encoding="utf-8")
    grant = ExternalReadGrant("folder", str(ref), (str(ref / "notes"), str(ref / "private.md")))
    walked: list[str] = []
    real_scandir = os.scandir

    def spy(path: object = ".") -> object:
        walked.append(str(path))
        return real_scandir(path)  # type: ignore[call-overload]

    def counts() -> list[dict[str, object]]:
        calls = (
            (glob_files_tool, {"pattern": "**/*"}),
            (grep_search_tool, {"pattern": "marker-folder"}),
            (grep_search_tool, {"pattern": "marker-folder", "include_glob": "notes/*"}),
        )
        with scoped_external_read(grant):
            return [tool({"path": str(ref), **extra}, workspace).metadata for tool, extra in calls]

    monkeypatch.setattr(os, "scandir", spy)
    with_items = counts()
    assert not [path for path in walked if "notes" in Path(path).parts]
    monkeypatch.setattr(os, "scandir", real_scandir)
    shutil.rmtree(ref / "notes")
    (ref / "private.md").unlink()
    assert counts() == with_items
