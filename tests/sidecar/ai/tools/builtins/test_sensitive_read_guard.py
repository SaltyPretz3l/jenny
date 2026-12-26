"""Row 214 S3: read_file, grep_search, glob_files and the other content readers keep a
project's credential files away from the model, with a reason, behind a default-on switch.

# new-test-file: one guard that spans seven tools; no existing test file owns that surface.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from sidecar.ai.error_codes import CMP_TOOL_POLICY_DENIED
from sidecar.ai.tools.builtins import settings as tool_settings
from sidecar.ai.tools.builtins.dataset import tool as dataset_tool
from sidecar.ai.tools.builtins.filesystem import read_file_tool
from sidecar.ai.tools.builtins.glob_files import glob_files_tool
from sidecar.ai.tools.builtins.grep_search import grep_search_tool
from sidecar.ai.tools.builtins.rich_files.base import RichSourceValidator
from sidecar.ai.tools.builtins.skills import (
    _reset_skill_tool_state,
    configure_skill_tool,
    load_skill_tool,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.workspace import WorkspaceGuard
from tests.sidecar._platform_skips import make_dir_link, requires_file_symlinks

SECRET = "hunter2-marker"
ORDINARY = "ordinary-marker"
# Matches SECRET without containing it, so a result that echoes the pattern is not a leak.
SECRET_PATTERN = "hunter2-mar[k]er"
SENSITIVE_FILES = (
    ".env",
    "config/.env.local",
    "keys/id_rsa",
    "certs/server.pem",
    ".aws/credentials",
    ".ssh/config",
)


@pytest.fixture
def flags():  # type: ignore[no-untyped-def]
    saved = dict(tool_settings._FEATURE_FLAGS)

    def configure(**values: bool) -> None:
        tool_settings.configure_shell_security({**saved, **values})

    try:
        yield configure
    finally:
        tool_settings.configure_shell_security(saved)


@pytest.fixture(autouse=True)
def _clean_skill_state() -> None:
    _reset_skill_tool_state()
    yield  # type: ignore[misc]
    _reset_skill_tool_state()


def _write(root: Path, relative: str, text: str) -> Path:
    path = root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def _project(tmp_path: Path) -> tuple[Path, WorkspaceGuard]:
    root = tmp_path / "project"
    for relative in SENSITIVE_FILES:
        _write(root, relative, f"TOKEN={SECRET}\n")
    _write(root, "README.md", f"# readme {ORDINARY}\n")
    _write(root, "src/secrets.py", f"VALUE = '{ORDINARY}'\n")
    (root / "sub").mkdir()
    return root, WorkspaceGuard(str(root))


def _refusal(call, *args) -> ToolExecutionFailure:  # type: ignore[no-untyped-def]
    with pytest.raises(ToolExecutionFailure) as caught:
        call(*args)
    return caught.value


def _assert_reason_without_leaks(failure: ToolExecutionFailure, root: Path) -> None:
    assert failure.code == CMP_TOOL_POLICY_DENIED
    assert failure.retryable is False
    assert "sensitive_path" in failure.message
    assert SECRET not in failure.message
    assert str(root) not in failure.message
    assert root.as_posix() not in failure.message


# -- read_file --------------------------------------------------------------------------------

REFUSED_PATHS = [
    ".env",
    ".ENV",
    "sub/../.env",
    "./.env",
    "config/.env.local",
    "keys/id_rsa",
    "certs/server.pem",
    ".aws/credentials",
    ".ssh/config",
    "ABSOLUTE",
]


@pytest.mark.parametrize("requested", REFUSED_PATHS)
def test_read_file_refuses_a_credentials_file_with_a_reason(
    tmp_path: Path, requested: str
) -> None:
    root, guard = _project(tmp_path)
    if requested == "ABSOLUTE":
        requested = str(guard.require_root() / ".env")
    elif not (root / requested).exists():
        _write(root, requested, f"TOKEN={SECRET}\n")  # a case-sensitive disk keeps .ENV apart

    failure = _refusal(read_file_tool, {"path": requested}, guard)

    _assert_reason_without_leaks(failure, root)
    assert "ask the user" in failure.message


@pytest.mark.parametrize(
    "extra",
    [{"offset": 0, "limit": 5}, {"headings": ["x"]}],
    ids=["paged", "headings"],
)
def test_read_file_refuses_before_paging_and_heading_checks(tmp_path: Path, extra: dict) -> None:
    root, guard = _project(tmp_path)

    failure = _refusal(read_file_tool, {"path": ".env", **extra}, guard)

    _assert_reason_without_leaks(failure, root)


def test_read_file_still_reads_ordinary_files(tmp_path: Path) -> None:
    _, guard = _project(tmp_path)

    assert ORDINARY in read_file_tool({"path": "src/secrets.py"}, guard).output
    assert ORDINARY in read_file_tool({"path": "README.md"}, guard).output


def test_read_file_reads_a_folder_named_env(tmp_path: Path) -> None:
    root = tmp_path / "venv-project"
    _write(root, ".env/lib/site.py", f"VALUE = '{ORDINARY}'\n")

    result = read_file_tool({"path": ".env/lib/site.py"}, WorkspaceGuard(str(root)))

    assert ORDINARY in result.output


@requires_file_symlinks()
def test_read_file_refuses_a_link_that_points_at_a_credentials_file(tmp_path: Path) -> None:
    root, guard = _project(tmp_path)
    (root / "notes.txt").symlink_to(root / ".env")

    failure = _refusal(read_file_tool, {"path": "notes.txt"}, guard)

    _assert_reason_without_leaks(failure, root)


@requires_file_symlinks()
def test_read_file_refuses_a_credentials_name_that_links_elsewhere(tmp_path: Path) -> None:
    root, guard = _project(tmp_path)
    (root / "plain.txt").write_text(f"{ORDINARY}\n", encoding="utf-8")
    (root / "sub" / ".env").symlink_to(root / "plain.txt")

    failure = _refusal(read_file_tool, {"path": "sub/.env"}, guard)

    _assert_reason_without_leaks(failure, root)


def test_read_file_refuses_through_a_directory_link_to_a_credentials_folder(
    tmp_path: Path,
) -> None:
    root, guard = _project(tmp_path)
    make_dir_link(root / "link", root / ".aws")

    failure = _refusal(read_file_tool, {"path": "link/credentials"}, guard)

    _assert_reason_without_leaks(failure, root)


# -- grep_search ------------------------------------------------------------------------------


def test_grep_search_leaves_credentials_files_out_and_counts_them(tmp_path: Path) -> None:
    root, guard = _project(tmp_path)

    result = grep_search_tool({"pattern": SECRET_PATTERN}, guard)

    assert SECRET not in result.output
    assert result.metadata["match_count"] == 0
    assert result.metadata["skipped_sensitive_files"] == len(SENSITIVE_FILES)
    assert f"Left out {len(SENSITIVE_FILES)} credentials or key file(s) (sensitive_path)" in (
        result.output
    )
    assert "No matches found" in result.output


def test_grep_search_still_finds_ordinary_files_and_says_what_it_left_out(
    tmp_path: Path,
) -> None:
    _, guard = _project(tmp_path)

    result = grep_search_tool({"pattern": "marker"}, guard)

    assert "README.md" in result.output and "src/secrets.py" in result.output
    assert SECRET not in result.output
    assert result.metadata["skipped_sensitive_files"] == len(SENSITIVE_FILES)


def test_grep_search_reports_zero_when_nothing_was_left_out(tmp_path: Path) -> None:
    root = tmp_path / "clean"
    _write(root, "a.txt", f"{ORDINARY}\n")

    result = grep_search_tool({"pattern": ORDINARY}, WorkspaceGuard(str(root)))

    assert result.metadata["skipped_sensitive_files"] == 0
    assert "credentials or key file" not in result.output


@pytest.mark.parametrize(
    "arguments",
    [
        {"include_glob": ".env*"},
        {"include_glob": "**/*.pem"},
        {"path": ".env"},
        {"path": "keys/id_rsa"},
        {"path": ".ssh"},
    ],
    ids=["include-env-glob", "include-pem", "root-is-the-file", "root-is-a-key", "root-is-folder"],
)
def test_grep_search_cannot_be_aimed_at_a_credentials_file(
    tmp_path: Path, arguments: dict
) -> None:
    _, guard = _project(tmp_path)

    result = grep_search_tool({"pattern": SECRET_PATTERN, **arguments}, guard)

    assert SECRET not in result.output
    assert result.metadata["skipped_sensitive_files"] >= 1
    assert "(sensitive_path)" in result.output


@requires_file_symlinks()
def test_grep_search_on_a_link_to_a_credentials_file_finds_nothing(tmp_path: Path) -> None:
    root, guard = _project(tmp_path)
    (root / "notes.txt").symlink_to(root / ".env")

    result = grep_search_tool({"pattern": SECRET_PATTERN, "path": "notes.txt"}, guard)

    assert SECRET not in result.output
    assert result.metadata["skipped_sensitive_files"] == 1


def test_grep_search_through_a_directory_link_to_a_credentials_folder(tmp_path: Path) -> None:
    root, guard = _project(tmp_path)
    make_dir_link(root / "link", root / ".aws")

    result = grep_search_tool({"pattern": SECRET_PATTERN, "path": "link"}, guard)

    assert SECRET not in result.output
    assert result.metadata["skipped_sensitive_files"] == 1


def test_grep_search_reads_a_folder_named_env(tmp_path: Path) -> None:
    root = tmp_path / "venv-project"
    _write(root, ".env/lib/site.py", f"VALUE = '{ORDINARY}'\n")

    result = grep_search_tool({"pattern": ORDINARY}, WorkspaceGuard(str(root)))

    assert ".env/lib/site.py" in result.output
    assert result.metadata["skipped_sensitive_files"] == 0


# -- glob_files -------------------------------------------------------------------------------


def test_glob_files_never_lists_credentials_files_and_counts_what_it_left_out(
    tmp_path: Path,
) -> None:
    _, guard = _project(tmp_path)

    result = glob_files_tool({"pattern": "**/*"}, guard)

    listed = set(result.output.splitlines())
    assert {"README.md", "src/secrets.py"} <= listed
    assert not listed & set(SENSITIVE_FILES)
    assert result.metadata["match_count"] == 2
    assert result.metadata["matched_count_scanned"] == 2
    assert result.metadata["skipped_sensitive_files"] == len(SENSITIVE_FILES)
    assert result.output.count("credentials or key file(s) (sensitive_path)") == 1


@pytest.mark.parametrize("pattern", [".env*", "**/*.pem", "keys/*", ".aws/*"])
def test_glob_files_pattern_aimed_at_credentials_files_lists_none(
    tmp_path: Path, pattern: str
) -> None:
    _, guard = _project(tmp_path)

    result = glob_files_tool({"pattern": pattern}, guard)

    assert result.metadata["match_count"] == 0
    assert result.metadata["skipped_sensitive_files"] >= 1
    assert "No files matched" in result.output
    assert "(sensitive_path)" in result.output


def test_glob_files_reports_zero_when_nothing_was_left_out(tmp_path: Path) -> None:
    root = tmp_path / "clean"
    _write(root, "a.txt", "x\n")

    result = glob_files_tool({"pattern": "*"}, WorkspaceGuard(str(root)))

    assert result.metadata["skipped_sensitive_files"] == 0
    assert "credentials or key file" not in result.output


def test_glob_files_lists_a_folder_named_env(tmp_path: Path) -> None:
    root = tmp_path / "venv-project"
    _write(root, ".env/lib/site.py", "x\n")

    result = glob_files_tool({"pattern": "**/*.py"}, WorkspaceGuard(str(root)))

    assert ".env/lib/site.py" in result.output
    assert result.metadata["skipped_sensitive_files"] == 0


# -- the other tools that return file content --------------------------------------------------


@pytest.mark.parametrize("requested", [".env", "certs/server.pem", ".aws/credentials", ".env.pdf"])
def test_rich_file_validation_refuses_a_credentials_file(tmp_path: Path, requested: str) -> None:
    root, guard = _project(tmp_path)
    if not (root / requested).exists():
        _write(root, requested, "x")

    with pytest.raises(ToolExecutionFailure) as caught:
        RichSourceValidator(guard).validate(requested_path=requested, adapter="document")

    _assert_reason_without_leaks(caught.value, root)


def test_rich_file_validation_still_accepts_an_ordinary_file(tmp_path: Path) -> None:
    _, guard = _project(tmp_path)

    source = RichSourceValidator(guard).validate(requested_path="README.md", adapter="document")

    assert source.workspace_path == "README.md"


def test_dataset_tools_refuse_a_named_credentials_file(tmp_path: Path) -> None:
    root, guard = _project(tmp_path)

    failure = _refusal(dataset_tool.dataset_inspect_tool, {"paths": [".env"]}, guard)

    _assert_reason_without_leaks(failure, root)


def test_dataset_glob_leaves_a_credentials_file_out(tmp_path: Path) -> None:
    root = tmp_path / "data-project"
    _write(root, "data/a.csv", "x\n1\n")
    _write(root, "data/.env.csv", f"x\n{SECRET}\n")
    guard = WorkspaceGuard(str(root))

    matched = dataset_tool._expand("data/*", guard)

    assert [path.name for path in matched] == ["a.csv"]


def test_load_skill_refuses_a_credentials_named_reference_and_reads_the_others(
    tmp_path: Path,
) -> None:
    skills_root = tmp_path / "bundled"
    _write(skills_root, "demo/SKILL.md", "---\nname: demo\ndescription: d\n---\n\nbody\n")
    _write(skills_root, "demo/references/guide.md", f"guide {ORDINARY}\n")
    _write(skills_root, "demo/references/id_rsa.md", f"TOKEN={SECRET}\n")
    configure_skill_tool({"skills_bundled_root": str(skills_root)})
    guard = WorkspaceGuard(None)

    failure = _refusal(
        load_skill_tool, {"name": "demo", "reference": "references/id_rsa.md"}, guard
    )

    assert failure.code == CMP_TOOL_POLICY_DENIED
    assert "sensitive_path" in failure.message
    assert str(skills_root) not in failure.message
    ok = load_skill_tool({"name": "demo", "reference": "references/guide.md"}, guard)
    assert ORDINARY in ok.output


# -- the switch -------------------------------------------------------------------------------


def test_guard_off_restores_the_old_behaviour_everywhere(tmp_path: Path, flags) -> None:  # type: ignore[no-untyped-def]
    root, guard = _project(tmp_path)
    flags(sensitive_path_guard=False)

    assert SECRET in read_file_tool({"path": ".env"}, guard).output
    grep = grep_search_tool({"pattern": SECRET_PATTERN}, guard)
    assert grep.metadata["match_count"] == len(SENSITIVE_FILES)
    assert grep.metadata["skipped_sensitive_files"] == 0
    assert "credentials or key file" not in grep.output
    glob = glob_files_tool({"pattern": "**/*"}, guard)
    assert set(SENSITIVE_FILES) <= set(glob.output.splitlines())
    assert glob.metadata["skipped_sensitive_files"] == 0
    source = RichSourceValidator(guard).validate(requested_path=".env", adapter="document")
    assert source.workspace_path == ".env"
    assert [path.name for path in dataset_tool._expand(".env", guard)] == [".env"]


# -- the decision itself (what a link does, without needing the privilege to make one) ---------


def test_the_decision_follows_the_real_path_and_the_spelled_path(tmp_path: Path) -> None:
    from sidecar.ai.tools.builtins.filesystem_common import is_sensitive_read

    root = tmp_path / "project"
    assert is_sensitive_read(root / ".env", root, "notes.txt")  # a link to a credentials file
    assert is_sensitive_read(root / "plain.txt", root, ".env")  # a credentials name linked away
    assert is_sensitive_read(root / "plain.txt", root, "a\\.AWS\\x")  # backslashes, any case
    assert is_sensitive_read(root / ".env" / "lib" / "x.py", root, "") is False
    assert is_sensitive_read(root / "src" / "secrets.py", root, "src/secrets.py") is False
    # An absolute spelling is judged below the project folder, not by where the project sits.
    inside_a_credentials_folder = tmp_path / ".docker" / "project"
    assert not is_sensitive_read(
        inside_a_credentials_folder / "a.txt",
        inside_a_credentials_folder,
        str(inside_a_credentials_folder / "a.txt"),
    )


# -- row 214 S7: git_diff / git_show and .env templates ---------------------------------------


def test_git_diff_and_git_show_redact_sensitive_files_and_allow_env_templates(
    tmp_path: Path, flags  # type: ignore[no-untyped-def]
) -> None:
    import subprocess

    from sidecar.ai.tools.builtins.git_ops import git_diff_tool, git_show_tool

    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    (repo / "app.py").write_text("x = 1\n", encoding="utf-8")
    (repo / ".env").write_text("API_KEY=initial-secret-1\n", encoding="utf-8")
    (repo / ".env.example").write_text("API_KEY=placeholder\n", encoding="utf-8")
    (repo / "kubeconfig").write_text("token: kube-secret-1\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "initial"], cwd=repo, check=True)

    (repo / "app.py").write_text("x = 2\n", encoding="utf-8")
    (repo / ".env").write_text("API_KEY=updated-secret-2\n", encoding="utf-8")
    (repo / ".env.example").write_text("API_KEY=example-2\n", encoding="utf-8")
    (repo / "kubeconfig").write_text("token: kube-secret-2\n", encoding="utf-8")
    guard = WorkspaceGuard(str(tmp_path))

    # Unfiltered git_diff keeps app.py and .env.example, omits .env and kubeconfig hunks.
    diff_out = git_diff_tool({"cwd": "repo"}, guard)
    assert "x = 2" in diff_out
    assert "example-2" in diff_out
    assert "updated-secret-2" not in diff_out
    assert "kube-secret-2" not in diff_out
    assert "diff omitted: credentials or key file (sensitive_path)" in diff_out

    # Explicit path on a sensitive file is refused; .env.example is allowed.
    for blocked in (".env", "kubeconfig"):
        with pytest.raises(ToolExecutionFailure) as exc:
            git_diff_tool({"cwd": "repo", "path": blocked}, guard)
        assert exc.value.code == CMP_TOOL_POLICY_DENIED
        assert "sensitive_path" in exc.value.message
        with pytest.raises(ToolExecutionFailure) as show_exc:
            git_show_tool({"cwd": "repo", "ref": "HEAD", "path": blocked}, guard)
        assert show_exc.value.code == CMP_TOOL_POLICY_DENIED

    assert "example-2" in git_diff_tool({"cwd": "repo", "path": ".env.example"}, guard)
    assert "placeholder" in git_show_tool({"cwd": "repo", "ref": "HEAD", "path": ".env.example"}, guard)

    # Unfiltered git_show omits sensitive patches from the commit.
    show_out = git_show_tool({"cwd": "repo", "ref": "HEAD"}, guard)
    assert "x = 1" in show_out
    assert "placeholder" in show_out
    assert "initial-secret-1" not in show_out
    assert "kube-secret-1" not in show_out
    assert "diff omitted: credentials or key file (sensitive_path)" in show_out

    comparison = {"cwd": "repo", "base": "HEAD", "ref": "HEAD"}
    with pytest.raises(ToolExecutionFailure) as denied:
        git_diff_tool({**comparison, "paths": ["app.py", ".env"]}, guard)
    assert denied.value.code == CMP_TOOL_POLICY_DENIED
    # Guard kill switch restores raw git_diff and git_show output.
    flags(sensitive_path_guard=False)
    assert "updated-secret-2" in git_diff_tool({"cwd": "repo", "path": ".env"}, guard)
    assert "initial-secret-1" in git_show_tool({"cwd": "repo", "ref": "HEAD", "path": ".env"}, guard)


def test_git_show_ref_colon_path_and_edge_cases_are_blocked_or_redacted(tmp_path: Path) -> None:
    import subprocess

    from sidecar.ai.tools.builtins.git_ops import git_diff_tool, git_show_tool
    from sidecar.ai.tools.builtins.git_tool_args import (
        _unquote_git_path,
        redact_sensitive_git_patch,
    )

    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    (repo / ".ssh").mkdir()
    (repo / ".ssh" / "known_hosts").write_text("host.example canary-ssh-1\n", encoding="utf-8")
    (repo / ".env").write_text("CANARY_ENV=blob-ref-1\n", encoding="utf-8")
    (repo / "notes.txt").write_text("hello\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "seed"], cwd=repo, check=True)
    make_dir_link(repo / "shortcut", repo / ".ssh")
    (repo / "extra.ovpn").write_text("canary-untracked-ovpn\n", encoding="utf-8")
    (repo / "plain.txt").write_text("plain\n", encoding="utf-8")
    guard = WorkspaceGuard(str(tmp_path))

    # <rev>:<path>, :<path>, :0:<path>, tree specs, and linked folder specs in ref are all refused.
    for blocked_ref in (
        "HEAD:.env",
        ":.env",
        ":0:.env",
        "HEAD:./.env",
        "HEAD:.ssh",
        "HEAD:shortcut/known_hosts",
    ):
        with pytest.raises(ToolExecutionFailure) as exc:
            git_show_tool({"cwd": "repo", "ref": blocked_ref}, guard)
        assert exc.value.code == CMP_TOOL_POLICY_DENIED, blocked_ref

    # Untracked listing drops sensitive names (extra.ovpn) while keeping plain.txt.
    no_changes = git_diff_tool({"cwd": "repo"}, guard)
    assert "plain.txt" in no_changes
    assert "extra.ovpn" not in no_changes

    # Patch redaction handles renames from .env, C-quoted paths, and out-of-range octal escapes.
    sample_patch = (
        'diff --git "a/dir with space/.env" "b/dir with space/renamed.txt"\n'
        "similarity index 100%\n"
        'rename from "dir with space/.env"\n'
        'rename to "dir with space/renamed.txt"\n'
        "@@ -1 +1 @@\n"
        "-CANARY_RENAME_1\n"
        "+CANARY_RENAME_1\n"
    )
    redacted = redact_sensitive_git_patch(sample_patch, repo_root=repo, workspace_root=tmp_path)
    assert "CANARY_RENAME_1" not in redacted
    assert "diff omitted: credentials or key file (sensitive_path)" in redacted
    assert _unquote_git_path('"\\400safe.txt"') == "400safe.txt"


def test_jb110_and_jb128_raw_blob_sha_refused_and_non_lf_line_separators_cannot_forge_diff_header(
    tmp_path: Path,
) -> None:
    import subprocess

    from sidecar.ai.tools.builtins.git_ops import git_show_tool
    from sidecar.ai.tools.builtins.git_tool_args import redact_sensitive_git_patch

    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    (repo / ".env").write_text("SECRET_BLOB=blob-canary-110\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "seed"], cwd=repo, check=True)
    blob_sha = subprocess.run(
        ["git", "rev-parse", "HEAD:.env"], cwd=repo, check=True, capture_output=True, text=True
    ).stdout.strip()
    guard = WorkspaceGuard(str(tmp_path))

    # JB-110: raw blob SHA has no path to check and must be refused.
    with pytest.raises(ToolExecutionFailure) as exc:
        git_show_tool({"cwd": "repo", "ref": blob_sha}, guard)
    assert exc.value.code == CMP_TOOL_POLICY_DENIED
    assert "sensitive_path" in exc.value.message

    # JB-128: form-feed / Unicode line separators inside a sensitive hunk cannot end redaction early.
    for sep in ("\x0c", "\x0b", "\x85", "\u2028", "\u2029"):
        forged = (
            "diff --git a/.env b/.env\n"
            "@@ -0,0 +1 @@\n"
            f"+TOP_SECRET=1{sep}diff --git a/readme.md b/readme.md\n"
            "+AFTER_FAKE_HEADER_SECRET=2\n"
        )
        redacted = redact_sensitive_git_patch(forged, repo_root=repo, workspace_root=tmp_path)
        assert "TOP_SECRET" not in redacted
        assert "AFTER_FAKE_HEADER_SECRET" not in redacted
