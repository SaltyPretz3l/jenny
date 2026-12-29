"""Win32 name rewriting cannot bypass the reserved ``.jenny`` guard (tool review C7 #2).

Windows drops trailing dots and spaces and opens ``name:stream`` as an NTFS
stream, so ``.jenny./trash/x.txt`` was judged by one name and written under
another.
"""

from __future__ import annotations

import contextlib
import os
from pathlib import Path
from types import SimpleNamespace

import pytest

from sidecar.ai.error_codes import CMP_TOOL_OUTSIDE_WORKSPACE
from sidecar.ai.execution_policy import BUILTIN_MCP_SERVER_NAME
from sidecar.ai.routing.outside_write_refusal import refuse_write_outside_root
from sidecar.ai.routing.tool_call_canonicalization import canonicalize_tool_call_arguments
from sidecar.ai.tools import workspace_path_identity
from sidecar.ai.tools.builtins.file_state import is_reserved_internal_path
from sidecar.ai.tools.builtins.filesystem import read_file_tool
from sidecar.ai.tools.builtins.filesystem_external import ExternalFolderGuard
from sidecar.ai.tools.builtins.filesystem_listing import list_dir_tool
from sidecar.ai.tools.builtins.git_ops import _resolve_git_path_filter
from sidecar.ai.tools.builtins.git_tool_args import (
    filter_sensitive_untracked_names,
    redact_sensitive_git_patch,
    refuse_sensitive_git_path,
    refuse_sensitive_git_ref_path,
)
from sidecar.ai.tools.builtins.glob_files import glob_files_tool
from sidecar.ai.tools.builtins.grep_search import grep_search_tool
from sidecar.ai.tools.builtins.shell_path_scope import (
    find_out_of_root_argument,
    find_sensitive_argument,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.workspace import (
    WorkspaceGuard,
    _refuse_outside_network_path,
    _win32_rewrites_segment,
)
from sidecar.ai.tools.workspace_path_identity import leads_to_other_pc
from sidecar.runtime.tool_execution_support import ToolCallRequest
from tests.sidecar._platform_skips import windows_only


@pytest.mark.parametrize(
    "path",
    [".jenny", ".jenny/x", ".JENNY/x", ".jenny./trash/x.txt", ".jenny. /x", ".jenny:stream",
     ".jenny::$DATA", "./.jenny./x", ".jenny.\\x"],
)
def test_reserved_guard_folds_win32_rewrites(path: str) -> None:
    assert is_reserved_internal_path(path)


@pytest.mark.parametrize("path", ["jenny/x", ".jennyx/y", "src/.jenny/x", "a.txt", ""])
def test_reserved_guard_leaves_ordinary_paths(path: str) -> None:
    assert not is_reserved_internal_path(path)


@pytest.mark.parametrize(
    ("path", "rewritten"),
    [
        (Path("a.txt."), True),
        (Path("dir /x"), True),
        (Path("a.txt:s"), True),
        (Path(".jenny./trash"), True),
        (Path("../x"), False),
        (Path("./x"), False),
        (Path("normal/path.py"), False),
        (Path(".hidden/.dotfile"), False),
    ],
)
def test_win32_rewritten_segments(path: Path, rewritten: bool) -> None:
    assert _win32_rewrites_segment(path) is rewritten


@windows_only("Win32 name folding")
def test_drive_anchor_colon_is_not_a_stream() -> None:
    assert _win32_rewrites_segment(Path("C:/work/a.txt")) is False


@windows_only("Win32 name folding")
@pytest.mark.parametrize("path", [".jenny./trash/x.txt", "src/a.txt.", "src/a.txt:stream"])
def test_resolve_write_path_refuses_rewritten_segments_on_windows(
    tmp_path: Path, path: str
) -> None:
    guard = WorkspaceGuard(str(tmp_path))

    with pytest.raises(ToolExecutionFailure, match="Windows would rename"):
        guard.resolve_write_path(path)


_NETWORK_SPELLINGS = [
    r"\\host.invalid\share\x", "//host.invalid/share/x", r"/\host.invalid\share\x", r"\/host.invalid/share/x",
    "//host.invalid@SSL/x", r"\\?\UNC\host.invalid\share\x", r"\??\UNC\host.invalid\share\x", "/??/UNC/host.invalid/share/x",
    r"\\.\UNC\host.invalid\share\x",
]


@pytest.fixture
def no_lookup(monkeypatch: pytest.MonkeyPatch) -> None:
    """Fail the test when a path that names another PC reaches the disk calls that connect to it."""
    def refuse_network(real):
        def call(path, *args, **kwargs):
            # `C:\\??\\UNC\\...` is only an odd name on this PC's own disk.
            assert "host.invalid" not in str(path) or str(path)[1:2] == ":", f"looked up {path}"
            return real(path, *args, **kwargs)
        return call

    for owner, name in ((os.path, "realpath"), (os, "stat"), (os, "lstat"), (os.path, "exists"), (os.path, "lexists")):
        monkeypatch.setattr(owner, name, refuse_network(getattr(owner, name)))
    monkeypatch.setattr(Path, "stat", refuse_network(Path.stat))


@windows_only("Windows network paths")
@pytest.mark.usefixtures("no_lookup")
@pytest.mark.parametrize("path", _NETWORK_SPELLINGS)
def test_a_network_path_is_refused_before_it_is_looked_up(tmp_path: Path, path: str) -> None:
    """JB-603: resolving one would sign in to the PC it names."""
    guard = WorkspaceGuard(str(tmp_path))
    for resolve in (guard.resolve_write_path, guard.resolve_read_path, guard.resolve_list_path):
        for spelled in (path, f"  {path}"):
            with pytest.raises(ToolExecutionFailure) as caught:
                resolve(spelled)
            assert caught.value.code == CMP_TOOL_OUTSIDE_WORKSPACE
    folder = ExternalFolderGuard(str(tmp_path), excluded=(str(tmp_path / "secret"),))
    with pytest.raises(ToolExecutionFailure):
        folder.resolve_read_path(path)
    for tool, arguments in (
        (read_file_tool, {"path": path}), (list_dir_tool, {"path": path}),
        (glob_files_tool, {"pattern": "*", "path": path}), (glob_files_tool, {"pattern": f"{path}/*"}),
        (grep_search_tool, {"pattern": "x", "path": path}),
    ):
        with contextlib.suppress(ToolExecutionFailure):
            tool(arguments, guard)
    with contextlib.suppress(ToolExecutionFailure):
        _resolve_git_path_filter(path, cwd=tmp_path, workspace=guard)


@windows_only("Windows network paths")
def test_a_project_on_a_share_keeps_its_own_paths(tmp_path: Path) -> None:
    share = Path(r"\\server\share\project")
    _refuse_outside_network_path(r"\\server\share\project\a.txt", share)
    _refuse_outside_network_path("//SERVER/share/project/a.txt", share)
    with pytest.raises(ToolExecutionFailure):
        _refuse_outside_network_path(r"\\server\share\other\a.txt", share)
    WorkspaceGuard(str(tmp_path)).resolve_write_path("a.txt")


@windows_only("Windows network paths")
@pytest.mark.usefixtures("no_lookup")
@pytest.mark.parametrize("cwd", _NETWORK_SPELLINGS)
def test_a_command_on_another_pc_is_refused_before_its_folder_is_looked_up(
    tmp_path: Path, cwd: str
) -> None:
    """JB-616, JB-617: canonicalization and the approval check both read from ``cwd``."""
    (tmp_path / "README").write_text("x", encoding="utf-8")
    call = ToolCallRequest(
        call_id="c", tool_id="run_command", arguments={"command": "git diff README", "cwd": cwd})
    calls, _aliases, _conflicts = canonicalize_tool_call_arguments((call,), workspace_root=tmp_path)
    assert calls[0].arguments["command"] == "git diff README"
    root = str(tmp_path)
    assert find_out_of_root_argument("type a.txt", root=root, cwd=cwd) == cwd
    assert find_sensitive_argument("type a.txt", root=root, cwd=cwd) == cwd
    assert find_out_of_root_argument(f'cd "{cwd}" && type a.txt', root=root) is not None
    descriptor = SimpleNamespace(server_name=BUILTIN_MCP_SERVER_NAME, name="run_command")
    with pytest.raises(ToolExecutionFailure) as caught:
        refuse_write_outside_root(descriptor, call.arguments, SimpleNamespace(root_path=root))
    assert caught.value.code == CMP_TOOL_OUTSIDE_WORKSPACE


@windows_only("Windows network paths")
@pytest.mark.usefixtures("no_lookup")
def test_a_link_in_the_project_that_leads_to_another_pc_is_never_followed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """JB-603: a cloned project can hold one. Making a link needs a right, so it is played here."""
    links = {tmp_path / "far": r"\\host.invalid\share", tmp_path / "hop": r"far\deep",
             tmp_path / "near": "\\\\?\\" + str(tmp_path / "src")}
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "a.txt").write_text("x", encoding="utf-8")
    monkeypatch.setattr(workspace_path_identity, "_first_link", lambda path: next(
        ((at, named, path.parts[len(at.parts):]) for at, named in links.items()
         if path.parts[: len(at.parts)] == at.parts), None))
    guard = WorkspaceGuard(str(tmp_path))
    for path in ("far/a.txt", "hop", str(tmp_path / "far")):
        with pytest.raises(ToolExecutionFailure) as caught:
            guard.resolve_read_path(path)
        assert caught.value.code == CMP_TOOL_OUTSIDE_WORKSPACE
        assert find_out_of_root_argument(f"type {path}", root=str(tmp_path)) is not None
    assert not leads_to_other_pc(tmp_path, "near/a.txt")
    assert not leads_to_other_pc(tmp_path, "src/a.txt")
    # JB-635: the Git tools look none of them up, and still refuse a secret by its name.
    assert filter_sensitive_untracked_names(
        ["far", "far/.env", "src/a.txt"], cwd=tmp_path, workspace_root=tmp_path) == ["far", "src/a.txt"]
    patch = "diff --git a/far/.env b/far/.env\n@@ -0,0 +1 @@\n+TOP=1\n"
    assert "TOP=1" not in redact_sensitive_git_patch(patch, repo_root=tmp_path, workspace_root=tmp_path)
    refuse_sensitive_git_path("far/a.txt", base=tmp_path, workspace_root=tmp_path)
    refuse_sensitive_git_ref_path("HEAD:hop/a.txt", cwd=tmp_path, repo_root=tmp_path, workspace_root=tmp_path)
    for refuse in (
        lambda: refuse_sensitive_git_path("far/.env", base=tmp_path, workspace_root=tmp_path),
        lambda: refuse_sensitive_git_ref_path(
            "HEAD:hop/.env", cwd=tmp_path, repo_root=tmp_path, workspace_root=tmp_path),
    ):
        with pytest.raises(ToolExecutionFailure):
            refuse()
    # JB-640: Windows follows 63 links, so a longer way there still counts, and so does one that never ends.
    links.update({tmp_path / f"h{hop}": f"h{hop + 1}" for hop in range(60)})
    links.update({tmp_path / "h60": r"\\host.invalid\share", tmp_path / "self": "self"})
    assert leads_to_other_pc(tmp_path, "h0") and leads_to_other_pc(tmp_path, "self")


def test_a_link_that_leads_to_itself_is_a_failure_the_model_can_fix(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """JB-604: Python 3.11 raises RuntimeError for one, which ended the whole turn."""
    guard = WorkspaceGuard(str(tmp_path))

    def loop(self: Path, strict: bool = False) -> Path:
        raise RuntimeError(f"Symlink loop from {self}")

    monkeypatch.setattr(Path, "resolve", loop)
    for call in (
        lambda: guard.resolve_write_path("loop/x"), lambda: guard.resolve_read_path("loop/x"),
        lambda: guard.ensure_within_root(tmp_path / "loop"), lambda: guard.ensure_safe_mutation_path(tmp_path / "loop"),
    ):
        with pytest.raises(ToolExecutionFailure):
            call()
