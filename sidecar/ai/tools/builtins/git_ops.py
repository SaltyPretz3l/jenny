"""Read-oriented git builtin tools."""

from __future__ import annotations

import os
import re
import stat
import subprocess  # noqa: F401 - compatibility seam for injected unit fakes.
from dataclasses import dataclass
from pathlib import Path

from sidecar.ai.error_codes import (
    CMP_TOOL_INVALID_PATH,
    CMP_TOOL_IO_FAILED,
    CMP_TOOL_POLICY_DENIED,
    CMP_TOOL_PRECONDITION_UNMET,
)
from sidecar.ai.tools.builtins.git_process import (
    OwnedProcessResult,
    resolve_git_blob_path,
    validate_git_blob_ref,
    validate_git_blob_text,
)
from sidecar.ai.tools.builtins.git_process import (
    git_environment as _git_environment,
)
from sidecar.ai.tools.builtins.git_process import (
    run_owned_git_process as _run_owned_process,
)
from sidecar.ai.tools.builtins.git_tool_args import (
    build_git_log_arguments,
    filter_sensitive_untracked_names,
    git_sensitive_guard_enabled,
    parse_line_window,
    parse_max_count,
    redact_sensitive_git_patch,
    ref_has_explicit_path,
    refuse_sensitive_git_path,
    refuse_sensitive_git_ref_path,
)
from sidecar.ai.tools.builtins.git_tool_args import (
    extract_boolean as _extract_boolean,
)
from sidecar.ai.tools.builtins.settings import (  # noqa: F401 - re-exported settings.
    GIT_TIMEOUT_SECONDS,
    MAX_GIT_TIMEOUT_SECONDS,
    configure_git_tools,
    git_timeout_seconds,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.workspace import WorkspaceGuard
from sidecar.ai.tools.workspace_path_identity import leads_to_other_pc, link_leads_to_other_pc

MAX_OUTPUT_CHARS = 32_000
MAX_COMPARE_REF = 256
MAX_COMPARE_PATHS = 24
MAX_COMPARE_PATH_LENGTH = 1024
# A file shown by git_show path=... is cut at a line boundary below the router's
# 16,000-character result cap, with the offset to continue from. Before this the
# router cut the middle out and the model had no way to page (2026-12-10 session).
BLOB_WINDOW_CHARS = 14_000
_OUTPUT_INCOMPLETE_NOTE = "\n...[output incomplete: git output exceeded the capture limit]"
MAX_DIFF_DETAIL_FILES = 200
MAX_DIFF_DETAIL_LINES = 20_000
# Git pointer files (.git gitfile, gitdir, commondir) are tiny single-line
# paths; a few KiB is a generous ceiling. Anything larger, a symlink, a
# FIFO/device, or non-UTF-8 bytes is a malformed / hostile artifact, not real
# git metadata, and is rejected before its contents can steer path resolution.
_GIT_METADATA_MAX_BYTES = 8 * 1024
_SHORTSTAT_PATTERN = re.compile(
    r"(\d+)\s+files?\s+changed"
    r"(?:,\s+(\d+)\s+insertions?\(\+\))?"
    r"(?:,\s+(\d+)\s+deletions?\(-\))?"
)


@dataclass(frozen=True)
class _ShortStat:
    files_changed: int
    lines_added: int
    lines_removed: int

    @property
    def total_lines_changed(self) -> int:
        return self.lines_added + self.lines_removed


def _truncate(text: str) -> str:
    if len(text) <= MAX_OUTPUT_CHARS:
        return text
    return f"{text[:MAX_OUTPUT_CHARS]}\n...[truncated]"


def _resolve_cwd(arguments: dict[str, object], workspace: WorkspaceGuard) -> Path:
    cwd_value = arguments.get("cwd")
    if cwd_value is not None and not isinstance(cwd_value, str):
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="tool argument 'cwd' must be a string",
            retryable=False,
        )
    cwd_explicit = True
    if cwd_value is None or not cwd_value.strip():
        # Blank/whitespace-only cwd is treated the same as an omitted cwd
        # rather than falling through to the generic "non-empty string"
        # path-resolution error, which carried no git-specific remediation.
        cwd = workspace.require_root()
        cwd_explicit = False
    else:
        try:
            cwd = workspace.resolve_list_path(cwd_value)
        except ToolExecutionFailure as error:
            # Rewrap with git-specific remediation naming the fallback and the
            # actual root path, so a model can self-correct instead of retrying
            # the same bad argument.
            root = workspace.root
            root_hint = f" ({root})" if root is not None else ""
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message=(
                    f"git tool argument 'cwd' is invalid: {error.message} "
                    f"Omit 'cwd' to use the tools workspace root{root_hint}."
                ),
                retryable=False,
            ) from error
    _validate_git_cwd(cwd, workspace, cwd_explicit=cwd_explicit)
    return cwd


def _extract_optional_string(arguments: dict[str, object], key: str) -> str | None:
    value = arguments.get(key)
    if value is None:
        return None
    if not isinstance(value, str):
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"tool argument '{key}' must be a string",
            retryable=False,
        )
    token = value.strip()
    if not token:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"tool argument '{key}' cannot be empty",
            retryable=False,
        )
    return token


def _extract_git_ref(arguments: dict[str, object], key: str) -> str | None:
    token = _extract_optional_string(arguments, key)
    if token is None:
        return None
    if token.startswith("-"):
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"tool argument '{key}' must not start with '-'",
            retryable=False,
        )
    return token


def _resolve_git_path_filter(raw_path: str, *, cwd: Path, workspace: WorkspaceGuard) -> str:
    requested = Path(raw_path)
    target = requested if requested.is_absolute() else cwd / requested
    resolved = workspace.ensure_within_root(target)
    return os.path.relpath(resolved, cwd).replace("\\", "/")


def _find_git_root(start: Path, workspace_root: Path) -> Path | None:
    current = start
    while current.is_relative_to(workspace_root):
        git_entry = current / ".git"
        if link_leads_to_other_pc(git_entry, workspace_root):
            return None  # looking it up would sign in to that PC (JB-661)
        if git_entry.is_dir() or git_entry.is_file():
            return current
        if current == workspace_root:
            break
        parent = current.parent
        if parent == current:
            break
        current = parent
    return None


def _read_git_metadata_file(path: Path, *, label: str) -> str:
    # Hardened read for the git pointer files that steer metadata resolution.
    # Regular-file-only (rejects symlink/FIFO/device), no-follow + non-blocking
    # open where the platform supports it, a pre/post identity check to defeat a
    # TOCTOU swap, a few-KiB size cap, and a STRICT UTF-8 decode. A lossy decode
    # or a followed symlink here could redirect worktree containment checks.
    try:
        pre_stat = os.lstat(path)
    except OSError as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"failed to stat git {label}: {error}",
            retryable=False,
        ) from error
    if stat.S_ISLNK(pre_stat.st_mode):
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"git {label} must not be a symlink",
            retryable=False,
        )
    if not stat.S_ISREG(pre_stat.st_mode):
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"git {label} must be a regular file",
            retryable=False,
        )
    open_flags = (
        os.O_RDONLY
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
        | getattr(os, "O_BINARY", 0)
    )
    try:
        fd = os.open(path, open_flags)
    except OSError as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"failed to open git {label}: {error}",
            retryable=False,
        ) from error
    try:
        post_stat = os.fstat(fd)
        if not stat.S_ISREG(post_stat.st_mode) or (
            (pre_stat.st_dev, pre_stat.st_ino) != (post_stat.st_dev, post_stat.st_ino)
        ):
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message=f"git {label} changed identity while being read",
                retryable=False,
            )
        raw = os.read(fd, _GIT_METADATA_MAX_BYTES + 1)
    finally:
        os.close(fd)
    if len(raw) > _GIT_METADATA_MAX_BYTES:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"git {label} is too large to be valid metadata",
            retryable=False,
        )
    try:
        return raw.decode("utf-8").strip()
    except UnicodeDecodeError as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"git {label} is not valid UTF-8",
            retryable=False,
        ) from error


def _require_on_this_pc(path: Path, root: Path, *, label: str) -> None:
    """Refuse a path on another PC from its text and its links, before it is looked up (JB-661)."""
    if leads_to_other_pc(root, str(path)):
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"git {label} leads to another computer, so it is not opened",
            retryable=False,
        )


def _resolve_git_metadata_path(base: Path, raw_value: str, *, label: str, root: Path) -> Path:
    token = raw_value.strip()
    if not token:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"git {label} cannot be empty",
            retryable=False,
        )
    candidate = Path(token)
    target = candidate if candidate.is_absolute() else base / candidate
    _require_on_this_pc(target, root, label=label)
    try:
        return target.resolve(strict=True)
    except OSError as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"failed to resolve git {label}: {error}",
            retryable=False,
        ) from error


def _validate_git_metadata_root(git_root: Path, workspace: WorkspaceGuard) -> None:
    workspace.ensure_within_root(git_root)
    git_entry = git_root / ".git"
    if git_entry.is_dir():
        workspace.ensure_within_root(git_entry)
        return
    if not git_entry.is_file():
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="path must point inside a git repository within the tools workspace root",
            retryable=False,
        )

    git_file = _read_git_metadata_file(git_entry, label=".git file")
    prefix = "gitdir:"
    if not git_file.lower().startswith(prefix):
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="unsupported .git file format inside the tools workspace root",
            retryable=False,
        )

    root = workspace.require_root()
    git_dir = _resolve_git_metadata_path(
        git_root, git_file[len(prefix) :], label="gitdir", root=root
    )
    if not git_dir.is_dir():
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="gitdir must resolve to a directory",
            retryable=False,
        )

    common_dir_file = git_dir / "commondir"
    if not os.path.lexists(common_dir_file):
        # Ordinary in-workspace gitfile layouts retain the original containment
        # rule. Only a mutually linked worktree layout may trust metadata outside
        # the selected checkout.
        workspace.ensure_within_root(git_dir)
        return

    common_dir = _resolve_git_metadata_path(
        git_dir,
        _read_git_metadata_file(common_dir_file, label="commondir"),
        label="commondir",
        root=root,
    )
    if not common_dir.is_dir():
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="git commondir must resolve to a directory",
            retryable=False,
        )

    _require_on_this_pc(common_dir / "worktrees", root, label="worktrees folder")
    expected_parent = (common_dir / "worktrees").resolve(strict=False)
    actual_parent = git_dir.parent.resolve(strict=False)
    if actual_parent != expected_parent:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="git worktree metadata does not match a trusted worktree layout",
            retryable=False,
        )

    backlink = _resolve_git_metadata_path(
        git_dir,
        _read_git_metadata_file(git_dir / "gitdir", label="worktree backlink"),
        label="worktree backlink",
        root=root,
    )
    expected_backlink = (git_root.resolve(strict=True) / ".git").resolve(strict=True)
    if backlink != expected_backlink:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="git worktree metadata does not match the workspace checkout",
            retryable=False,
        )


def _validate_git_cwd(
    cwd: Path, workspace: WorkspaceGuard, *, cwd_explicit: bool = True
) -> Path:
    workspace_root = workspace.require_root()
    git_root = _find_git_root(cwd, workspace_root)
    if git_root is None:
        raise ToolExecutionFailure(
            code=CMP_TOOL_PRECONDITION_UNMET,
            message=_non_repo_message(cwd, workspace_root, cwd_explicit=cwd_explicit),
            retryable=False,
            error_details={
                "precondition_id": "git_repo",
                "failure_class": "precondition_unmet",
            },
        )
    _validate_git_metadata_root(git_root, workspace)
    return git_root.resolve()


def _non_repo_message(cwd: Path, workspace_root: Path, *, cwd_explicit: bool) -> str:
    """Explain a missing repository without nonsense remediation.

    When the caller never passed 'cwd' the resolved directory *is* the workspace
    root, so "Omit 'cwd' to use the workspace root" told the model to do what it
    had already done. Split the two lanes so each one only offers a step that can
    actually change the outcome.
    """

    if not cwd_explicit:
        return (
            f"The tools workspace root ({workspace_root}) is not a git repository, so git "
            "tools are unavailable here. Pass 'cwd' pointing at a git checkout under the "
            "workspace root if one exists."
        )
    return (
        f"git tool 'cwd' ({cwd}) is not inside a git repository within the tools "
        f"workspace root ({workspace_root}). Omit 'cwd' to use the workspace root, "
        "or pass a 'cwd' that points inside a git checkout under it."
    )


def _run_git_completed(arguments: list[str], *, cwd: Path,
                       workspace: WorkspaceGuard | None = None,
                       env_overrides: dict[str, str] | None = None) -> OwnedProcessResult:
    git_root = _validate_git_cwd(cwd, workspace) if workspace is not None else None
    trusted_root = (git_root if workspace is not None
                    and git_root == workspace.require_root().resolve() else None)
    # The validated checkout is the work tree: a repository-controlled
    # core.worktree must not redirect git to files outside the workspace.
    work_tree = [f"--work-tree={git_root}"] if git_root is not None else []
    try:
        completed = _run_owned_process(
            ["git", "--no-pager", "--no-optional-locks", *work_tree, *arguments],
            cwd=cwd,
            timeout_seconds=git_timeout_seconds(),
            env={**_git_environment(), **(env_overrides or {})},
            trusted_repo_root=trusted_root,
            repo_root=git_root,
        )
    except FileNotFoundError as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message="git is not installed or not available on PATH",
            retryable=False,
        ) from error
    except OSError as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message=f"failed to run git command: {error}",
            retryable=True,
        ) from error
    if getattr(completed, "timed_out", False):
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message="git command timed out",
            retryable=True,
        )
    return completed


@dataclass(frozen=True)
class _GitOutput:
    stdout: str
    # The capture limit or an unfinished drain cut the output short.
    incomplete: bool


def _run_git_output(arguments: list[str], *, cwd: Path,
                    workspace: WorkspaceGuard | None = None,
                    env_overrides: dict[str, str] | None = None) -> _GitOutput:
    """Run git and raise on a non-zero exit; shared by the text and raw readers."""
    completed = _run_git_completed(
        arguments, cwd=cwd, workspace=workspace, env_overrides=env_overrides
    )
    stdout = completed.stdout or ""
    if completed.returncode != 0:
        stderr = _truncate(completed.stderr or "")
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message=stderr.strip() or _truncate(stdout).strip() or "git command failed",
            retryable=False,
        )
    # Injected CompletedProcess-style fakes (tests and the cleanup-observation
    # seam) carry no capture flags, so these two stay optional reads.
    incomplete = bool(getattr(completed, "drain_incomplete", False)) or bool(
        getattr(getattr(completed, "output", None), "truncated", False)
    )
    return _GitOutput(stdout=stdout, incomplete=incomplete)


def _with_incomplete_note(text: str, output: _GitOutput) -> str:
    return f"{text}{_OUTPUT_INCOMPLETE_NOTE}" if output.incomplete else text


def _run_git(arguments: list[str], *, cwd: Path,
             workspace: WorkspaceGuard | None = None,
             env_overrides: dict[str, str] | None = None) -> str:
    output = _run_git_output(
        arguments, cwd=cwd, workspace=workspace, env_overrides=env_overrides
    )
    return _with_incomplete_note(_truncate(output.stdout).strip(), output)


def _run_git_raw(arguments: list[str], *, cwd: Path,
             workspace: WorkspaceGuard | None = None) -> str:
    # Machine-parsed output (porcelain -z, ls-tree): no note is appended.
    return _run_git_output(arguments, cwd=cwd, workspace=workspace).stdout


def _run_git_blob(ref: str, path: str, *, cwd: Path,
                  workspace: WorkspaceGuard | None = None,
                  window: tuple[int | None, int | None] = (None, None)) -> str:
    output = _run_git_output(
        ["show", "--no-show-signature", f"{ref}:{path}"],
        cwd=cwd,
        workspace=workspace,
    )
    validate_git_blob_text(output.stdout)
    return _with_incomplete_note(_blob_window(output.stdout, ref, path, *window), output)


def _blob_window(text: str, ref: str, path: str, offset: int | None, limit: int | None) -> str:
    """The file unchanged when it fits and no window was asked for; else whole lines,
    numbered like read_file (0-based offset), with the offset to continue from."""
    if offset is None and limit is None and len(text) <= BLOB_WINDOW_CHARS:
        return text
    lines = text.splitlines(keepends=True)
    start = min(offset or 0, len(lines))
    stop = len(lines) if limit is None else min(len(lines), start + limit)
    end, used = start, 0
    while end < stop and (end == start or used + len(lines[end]) <= BLOB_WINDOW_CHARS):
        used += len(lines[end])
        end += 1
    body = "".join(lines[start:end])[:BLOB_WINDOW_CHARS]
    if end == start:
        return f"path: {path} at {ref}\noffset {offset or 0} is past the end ({len(lines)} lines)\n"
    header = (
        f"path: {path} at {ref}\n"
        f"returned: lines {start + 1}-{end} of {len(lines)} (offset is 0-based)\n\n"
    )
    footer = (
        f"\n...[more lines follow; call git_show again with this ref and path and offset={end}]"
        if end < len(lines) else ""
    )
    return header + body + footer


def _parse_shortstat(output: str) -> _ShortStat | None:
    # A range (git show A..B) prints one shortstat line per commit; judge the sum.
    matches = list(_SHORTSTAT_PATTERN.finditer(output))
    if not matches:
        return None
    return _ShortStat(
        files_changed=sum(int(match.group(1) or 0) for match in matches),
        lines_added=sum(int(match.group(2) or 0) for match in matches),
        lines_removed=sum(int(match.group(3) or 0) for match in matches),
    )


def _diff_is_oversized(stats: _ShortStat) -> bool:
    return (
        stats.files_changed > MAX_DIFF_DETAIL_FILES
        or stats.total_lines_changed > MAX_DIFF_DETAIL_LINES
    )


def _format_oversized_diff_response(summary: str, *, subject: str) -> str:
    normalized_summary = summary.strip() or "Summary unavailable."
    if subject == "commit":
        guidance = "Patch omitted because the commit diff is too large; narrow with git_diff path=... or inspect a smaller ref range."
    else:
        guidance = "Patch omitted because the diff is too large; narrow with path=... or diff a smaller ref range."
    return f"{normalized_summary}\n\n({guidance})"


# A submodule's worktree is examined by a child git that reads the submodule's
# own config, where the parent's -c overrides cannot name its filters (security
# review 2026-10-25 item 16). "dirty" still reports submodule commit changes.
_SKIP_SUBMODULE_WORKTREES = "--ignore-submodules=dirty"


def _build_git_diff_arguments(
    *,
    staged: bool,
    ref: str | None,
    path_filter: str | None,
    shortstat: bool = False,
) -> list[str]:
    arguments = ["diff", "--no-ext-diff", "--no-textconv", _SKIP_SUBMODULE_WORKTREES]
    if shortstat:
        arguments.append("--shortstat")
    if staged:
        arguments.append("--cached")
    if ref is not None:
        arguments.append(ref)
    if path_filter is not None:
        # Literal, like _paths_at_ref: a model path is a file name, not a glob.
        arguments.extend(["--", f":(literal){path_filter}"])
    elif ref is not None:
        # The ref is always a revision, never a path that happens to match.
        arguments.append("--")
    return arguments


# The English shortstat wording is only stable under the C locale.
_C_LOCALE = {"LC_ALL": "C"}


def _patch_was_cut(output: _GitOutput) -> bool:
    return output.incomplete or len(output.stdout) > MAX_OUTPUT_CHARS


def _truncated_patch_response(patch: _GitOutput, summary: str, *, subject: str) -> str:
    target = "the commit diff" if subject == "commit" else "the diff"
    stats = f" {summary.strip()}." if summary.strip() else ""
    return (
        f"{_truncate(patch.stdout).strip()}\n\n(Patch truncated; {target} is larger than "
        f"{MAX_OUTPUT_CHARS} characters.{stats} Narrow with path=... to see the rest.)"
    )


def git_status_tool(arguments: dict[str, object], workspace: WorkspaceGuard) -> str:
    cwd = _resolve_cwd(arguments, workspace)
    output = _run_git(
        ["status", "--short", "--branch", _SKIP_SUBMODULE_WORKTREES], cwd=cwd, workspace=workspace
    )
    return output or "(clean working tree)"


def git_log_tool(arguments: dict[str, object], workspace: WorkspaceGuard) -> str:
    ref = _extract_git_ref(arguments, "ref")
    raw_path_filter = _extract_optional_string(arguments, "path")
    cwd = _resolve_cwd(arguments, workspace)
    path_filter = None
    if raw_path_filter is not None:
        path_filter = _resolve_git_path_filter(raw_path_filter, cwd=cwd, workspace=workspace)
    output = _run_git(
        build_git_log_arguments(
            max_count=parse_max_count(arguments), ref=ref, path_filter=path_filter
        ),
        cwd=cwd,
        workspace=workspace,
    )
    return output or "(no commits found)"


_UNTRACKED_NAMES_SHOWN = 20


def _no_changes_text(cwd: Path, workspace: WorkspaceGuard, path_filter: str | None) -> str:
    """Name new untracked files: git diff never shows them (row 129, B4)."""
    try:
        listing = _run_git_output(
            ["ls-files", "--others", "--exclude-standard", "-z",
             *(["--", f":(literal){path_filter}"] if path_filter is not None else [])],
            cwd=cwd, workspace=workspace,
        )
    except ToolExecutionFailure:
        return "(no changes found)"  # a slow or failed listing never fails a clean diff
    names = [
        name for name in listing.stdout.split("\0")
        if name and not name.startswith(".jenny/")
    ]
    if listing.incomplete and names:
        names.pop()  # the capture cut the last name short
    names = filter_sensitive_untracked_names(
        names, cwd=cwd, workspace_root=workspace.require_root().resolve()
    )
    if not names:
        return "(no changes found)"
    shown = ", ".join(names[:_UNTRACKED_NAMES_SHOWN])
    more = f" and {len(names) - _UNTRACKED_NAMES_SHOWN} more" if (
        len(names) > _UNTRACKED_NAMES_SHOWN) else ""
    return (
        f"(no changes to tracked files. {len(names)} new untracked file(s) that git diff "
        f"does not show: {shown}{more}. Read them with read_file.)"
    )


def _comparison_commit(ref: str, cwd: Path, workspace: WorkspaceGuard) -> str:
    if len(ref) > MAX_COMPARE_REF or ":" in ref or ".." in ref or "\x00" in ref:
        raise ToolExecutionFailure(code=CMP_TOOL_INVALID_PATH, message="Expected one commit per endpoint.")
    oid = _run_git(
        ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"], cwd=cwd, workspace=workspace,
    ).strip()
    if not re.fullmatch(r"[a-f0-9]{40}(?:[a-f0-9]{24})?", oid):
        raise ToolExecutionFailure(code=CMP_TOOL_INVALID_PATH, message="Could not pin commit.")
    return oid


def _comparison_paths(arguments: dict[str, object], cwd: Path, workspace: WorkspaceGuard) -> list[str]:
    paths = arguments.get("paths", [])
    if not isinstance(paths, list) or len(paths) > MAX_COMPARE_PATHS or ("path" in arguments and "paths" in arguments):
        raise ToolExecutionFailure(code=CMP_TOOL_INVALID_PATH, message="Use path or up to 24 literal paths.")
    filters = []
    for path in [arguments["path"]] if "path" in arguments else paths:
        if not isinstance(path, str) or not path.strip() or len(path) > MAX_COMPARE_PATH_LENGTH or "\x00" in path:
            raise ToolExecutionFailure(code=CMP_TOOL_INVALID_PATH, message="Expected a literal path.")
        relative = _resolve_git_path_filter(path, cwd=cwd, workspace=workspace)
        # Never substitute a link's current target for a historical path.
        if Path(os.path.abspath(cwd / path)) != Path(os.path.abspath(cwd / relative)):
            raise ToolExecutionFailure(code=CMP_TOOL_INVALID_PATH, message="Linked comparison path.")
        refuse_sensitive_git_path(relative, base=cwd, workspace_root=workspace.require_root(), requested=path)
        filters.append(f":(literal){relative}")
    return filters


def _comparison_page(text: str, arguments: dict[str, object], heading: str) -> str:
    offset, limit = parse_line_window(arguments)
    start = offset or 0
    rows = text.splitlines(keepends=True)
    lines = [heading]
    size = 0
    for row in rows[start:start + (limit or len(rows))]:
        if size + len(row) > BLOB_WINDOW_CHARS:
            break
        lines.append(row)
        size += len(row)
    end = start + len(lines) - 1
    if end < len(rows):
        lines.append(f"\n[repeat with pinned commits and offset={end}]" if end > start
                     else "\n[line too large to display, narrow the comparison]")
    elif start >= len(rows):
        lines.append("(no more changes)")
    return "".join(lines)


def _compare_commits(arguments: dict[str, object], cwd: Path, workspace: WorkspaceGuard) -> str:
    base, ref = (_extract_git_ref(arguments, key) for key in ("base", "ref"))
    view = arguments.get("view", "patch")
    if not base or not ref or view not in ("patch", "names", "stat") or _extract_boolean(arguments, "staged"):
        raise ToolExecutionFailure(code=CMP_TOOL_INVALID_PATH, message="Use base and ref without staged.")
    left, right = (_comparison_commit(value, cwd, workspace) for value in (base, ref))
    if arguments.get("offset") and (base, ref) != (left, right):
        raise ToolExecutionFailure(code=CMP_TOOL_INVALID_PATH, message="Continue with both full commit IDs.")
    paths = _comparison_paths(arguments, cwd, workspace)
    args = ["diff", "--no-ext-diff", "--no-textconv", _SKIP_SUBMODULE_WORKTREES, "--no-color"]
    if view != "patch":
        args.extend(["--no-renames", "--name-only" if view == "names" else "--numstat"])
    result = _run_git_output([*args, left, right, "--", *paths], cwd=cwd, workspace=workspace)
    text = result.stdout
    if view == "patch":
        root = workspace.require_root().resolve()
        text = redact_sensitive_git_patch(text, repo_root=_find_git_root(cwd, root), workspace_root=root)
    heading = f"base={left} ref={right} view={view}\n"
    if result.incomplete:
        heading += "[capture incomplete, narrow with paths]\n"
    return _comparison_page(text, arguments, heading)


def _wants_comparison(arguments: dict[str, object]) -> bool:
    # Models send empty or default values for options they mean as "not given" (JB-296):
    # only a value that asks for something picks the two-commit mode.
    if any(arguments.get(key) not in (None, "", []) for key in ("base", "paths")):
        return True
    return (arguments.get("view") not in (None, "", "patch")
            or arguments.get("offset") not in (None, "", 0, "0"))


def git_diff_tool(arguments: dict[str, object], workspace: WorkspaceGuard) -> str:
    if _wants_comparison(arguments):
        return _compare_commits(arguments, _resolve_cwd(arguments, workspace), workspace)
    staged = _extract_boolean(arguments, "staged", default=False)
    ref = _extract_git_ref(arguments, "ref")
    raw_path_filter = _extract_optional_string(arguments, "path")
    cwd = _resolve_cwd(arguments, workspace)
    workspace_root = workspace.require_root().resolve()
    repo_root = _find_git_root(cwd, workspace_root)
    path_filter = None
    if raw_path_filter is not None:
        path_filter = _resolve_git_path_filter(raw_path_filter, cwd=cwd, workspace=workspace)
        refuse_sensitive_git_path(
            path_filter, base=cwd, workspace_root=workspace_root, requested=raw_path_filter
        )

    patch = _run_git_output(
        _build_git_diff_arguments(staged=staged, ref=ref, path_filter=path_filter),
        cwd=cwd, workspace=workspace,
    )
    redacted_stdout = redact_sensitive_git_patch(
        patch.stdout, repo_root=repo_root, workspace_root=workspace_root
    )
    redacted_patch = _GitOutput(stdout=redacted_stdout, incomplete=patch.incomplete)
    if not _patch_was_cut(redacted_patch):
        if redacted_patch.stdout.strip() or staged or ref is not None:
            return redacted_patch.stdout.strip() or "(no changes found)"
        return _no_changes_text(cwd, workspace, path_filter)
    # Only a patch too large to return pays for the summary.
    shortstat_output = _run_git(
        _build_git_diff_arguments(
            staged=staged, ref=ref, path_filter=path_filter, shortstat=True,
        ),
        cwd=cwd, workspace=workspace, env_overrides=_C_LOCALE,
    )
    stats = _parse_shortstat(shortstat_output)
    if stats is not None and _diff_is_oversized(stats):
        return _format_oversized_diff_response(shortstat_output, subject="diff")
    return _truncated_patch_response(redacted_patch, shortstat_output, subject="diff")


_COMMIT_ONLY_HEAD_REF_RE = re.compile(r"^HEAD(?:[~^]\d*)*$")


def _refuse_raw_git_blob_ref(ref: str, *, cwd: Path, workspace: WorkspaceGuard) -> None:
    """Refuse ``git_show`` on an anonymous blob SHA/tag that has no path to check (JB-110/153)."""
    if not git_sensitive_guard_enabled() or ref_has_explicit_path(ref) or _COMMIT_ONLY_HEAD_REF_RE.match(ref):
        return
    obj_type = _run_git(
        ["cat-file", "-t", "--end-of-options", ref], cwd=cwd, workspace=workspace
    ).strip()
    if obj_type == "tag":
        obj_type = _run_git(
            ["cat-file", "-t", "--end-of-options", f"{ref}^{{}}"], cwd=cwd, workspace=workspace
        ).strip()
    if obj_type == "blob":
        raise ToolExecutionFailure(
            code=CMP_TOOL_POLICY_DENIED,
            message=(
                "git_show cannot display a raw blob object without a path (sensitive_path); "
                "pass a commit ref and path instead."
            ),
            retryable=False,
        )


def git_show_tool(arguments: dict[str, object], workspace: WorkspaceGuard) -> str:
    ref = _extract_git_ref(arguments, "ref") or "HEAD"
    cwd = _resolve_cwd(arguments, workspace)
    workspace_root = workspace.require_root().resolve()
    repo_root = _find_git_root(cwd, workspace_root)
    raw_path = _extract_optional_string(arguments, "path")
    window = parse_line_window(arguments)
    # A limit alone is harmless: a commit comes back whole, or cut to size below. An offset asks for a page of it.
    if raw_path is None and window[0]:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="git_show offset pages a file: pass path with it",
            retryable=False,
        )
    if raw_path is not None:
        validate_git_blob_ref(ref)
        if repo_root is None:
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message="git_show path requires cwd inside a repository within the workspace",
                retryable=False,
            )
        blob_path = resolve_git_blob_path(
            raw_path, cwd=cwd, repo_root=repo_root, workspace=workspace
        )
        refuse_sensitive_git_path(
            blob_path, base=repo_root, workspace_root=workspace_root, requested=raw_path
        )
        return _run_git_blob(ref, blob_path, cwd=cwd, workspace=workspace, window=window)

    refuse_sensitive_git_ref_path(ref, cwd=cwd, repo_root=repo_root, workspace_root=workspace_root)
    _refuse_raw_git_blob_ref(ref, cwd=cwd, workspace=workspace)
    show = ["show", "--no-show-signature", "--no-ext-diff", "--no-textconv"]
    patch = _run_git_output(
        [*show, "--stat", "--patch", "--end-of-options", ref],
        cwd=cwd, workspace=workspace,
    )
    redacted_stdout = redact_sensitive_git_patch(
        patch.stdout, repo_root=repo_root, workspace_root=workspace_root
    )
    redacted_patch = _GitOutput(stdout=redacted_stdout, incomplete=patch.incomplete)
    if not _patch_was_cut(redacted_patch):
        return redacted_patch.stdout.strip() or "(no commit details found)"
    shortstat_output = _run_git(
        [*show, "--format=", "--shortstat", "--end-of-options", ref],
        cwd=cwd, workspace=workspace, env_overrides=_C_LOCALE,
    )
    stats = _parse_shortstat(shortstat_output)
    if stats is not None and _diff_is_oversized(stats):
        metadata_output = _run_git(
            ["show", "--no-show-signature", "--format=medium", "--no-patch",
             "--end-of-options", ref],
            cwd=cwd, workspace=workspace,
        )
        summary_output = "\n".join(
            part for part in (metadata_output.strip(), shortstat_output.strip()) if part
        )
        return _format_oversized_diff_response(summary_output, subject="commit")
    return _truncated_patch_response(redacted_patch, shortstat_output, subject="commit")
