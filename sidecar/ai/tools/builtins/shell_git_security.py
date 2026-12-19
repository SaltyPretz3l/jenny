"""Fail-closed git subcommand classifier helpers for ``shell_security``."""

from __future__ import annotations

import re

from sidecar.ai.tools.builtins.shell_security_tokens import _strip_surrounding_quotes

_MIN_GIT_CONFIG_GET_ARGS = 2

_GIT_READ_SUBCOMMANDS = frozenset({
    "status", "log", "diff", "rev-parse", "ls-files", "ls-tree",
    "blame", "describe", "shortlog", "merge-base", "grep",
})
_GIT_LOG_PATCH_LONG_OPTS = frozenset({
    "--unified", "--binary", "--patch", "--patch-with-raw", "--patch-with-stat",
    "--cc", "--dd", "--remerge-diff", "--ext-diff", "--full-diff", "--combined-all-paths",
})
_GIT_SAFE_CONFIG_KEYS = frozenset({
    "color.ui", "color.diff", "color.status", "color.branch", "color.grep",
    "core.quotepath",
    "diff.renames", "diff.algorithm", "diff.noprefix",
    "log.date", "log.decorate", "log.abbrevcommit",
    "status.showuntrackedfiles", "status.short", "status.branch",
    "grep.linenumber", "grep.patterntype",
})
_GIT_GREP_VALUE_LONG_OPTS = frozenset({
    "--after-context", "--before-context", "--context",
    "--max-count", "--max-depth", "--threads",
})
_GIT_SHOW_NO_PATCH_LONG_OPTS = frozenset({
    "--no-patch", "--stat", "--numstat", "--shortstat",
    "--summary", "--name-only", "--name-status",
})


def _is_no_patch_opt(arg: str) -> bool:
    """True for ``-s`` (case-sensitive, never ``-S`` pickaxe) or long metadata-only flags."""
    return arg == "-s" or (
        arg.startswith("--") and arg.split("=", 1)[0].lower() in _GIT_SHOW_NO_PATCH_LONG_OPTS
    )
_GIT_CAT_FILE_META_OPTS = frozenset({"-t", "-s", "-e"})
_GIT_CAT_FILE_CONTENT_OPTS = frozenset({
    "-p", "--textconv", "--filters", "--batch", "--batch-all-objects",
})
_GIT_SAFE_COMMIT_REF_RE = re.compile(
    r"^(?:head|@(?:\{u(?:pstream)?\})?)(?:[~^]\d*)*$", re.IGNORECASE,
)
_GIT_WORKTREE_LIST = frozenset({"list", "--porcelain", "-v", "--verbose", "-z"})  # all else writes
_GIT_READ_ARGUMENTS = {
    "branch": frozenset({"--list", "-a", "-r", "-v"}),
    "remote": frozenset({"-v"}),
    "tag": frozenset({"-l", "--list"}),
}
# Git verbs known to mutate the repository. Every verb outside the read-only
# allowlist above needs approval; this set only sharpens the reason text.
_GIT_WRITE_SUBCOMMANDS = frozenset({
    "commit", "push", "branch", "merge", "rebase", "reset", "checkout", "switch",
    "pull", "fetch", "cherry-pick", "revert", "clean", "rm", "mv", "add", "restore",
    "stash", "config", "submodule", "worktree", "gc", "prune", "am", "apply",
    "format-patch", "tag", "remote", "init", "clone",
})


def skip_git_global_options(argv: list[str]) -> tuple[str, int] | None:
    """Return the git subcommand and index from *argv*, skipping global options.

    Global options: ``-c key=val``, ``-C path``, ``--git-dir=X``,
    ``--work-tree=X``, ``--namespace=X``, ``--no-pager``, ``--bare``.
    Returns ``None`` when no subcommand is found.
    """
    i = 1  # skip "git" itself
    while i < len(argv):
        token = argv[i]
        if token in ("-c", "-C", "--git-dir", "--work-tree", "--namespace"):
            i += 2  # skip flag + value
            continue
        if token.startswith(("--git-dir=", "--work-tree=", "--namespace=")):
            i += 1
            continue
        if token in ("--no-pager", "--bare", "--no-replace-objects"):
            i += 1
            continue
        if token.startswith("-") and not token.startswith("--"):
            # single-char flag clusters we don't recognise — skip
            i += 1
            continue
        return token.lower(), i
    return None


def _git_has_patch_option(pre_dash_args: list[str]) -> bool:
    for arg in pre_dash_args:
        name = arg.split("=", 1)[0].lower()
        if name.startswith("--") and any(opt.startswith(name) for opt in _GIT_LOG_PATCH_LONG_OPTS):
            return True
        if arg.startswith("-") and not arg.startswith("--") and any(c in arg[1:] for c in "cpuLU"):
            return True
    return False


def _git_is_no_index_option(arg: str) -> bool:
    name = arg.split("=", 1)[0].lower()
    return name.startswith("--no-i") and "--no-index".startswith(name)


def _is_explicit_file_pathspec(arg: str) -> bool:
    """True for a plain file pathspec with an extension (no magic, wildcards, or dir forms)."""
    if not arg or arg.startswith(":") or arg.endswith(("/", "\\")):
        return False
    if any(ch in arg for ch in "*?["):
        return False
    base = arg.rsplit("/", 1)[-1].rsplit("\\", 1)[-1]
    if base in ("", ".", "..") or base.startswith(".") or base.endswith("."):
        return False
    return "." in base


def _is_unambiguous_path_operand(arg: str) -> bool:
    """True when *arg* cannot be interpreted as a git revision (``src/``, ``.``, ``./...``)."""
    if not arg or any(ch in arg for ch in ":^~@") or ".." in arg:
        return False
    return arg == "." or arg.startswith(("./", ".\\")) or arg.endswith(("/", "\\"))


def _git_show_is_safe_read(raw_args: list[str]) -> bool:
    """Allow ``git show`` only for explicit object paths or metadata."""
    if "--" in raw_args:
        sep = raw_args.index("--")
        pre, post = raw_args[:sep], raw_args[sep + 1 :]
    else:
        pre, post = raw_args, []
    if _git_has_patch_option(pre):
        return False
    refs = [arg for arg in pre if not arg.startswith("-")]
    # Explicit `rev:path` (never a raw blob) lets shell_path_scope check the path after `:`.
    if refs and not post and all(
        ref.count(":") == 1 and _GIT_SAFE_COMMIT_REF_RE.fullmatch(ref.split(":")[0])
        and ref.split(":")[1] not in ("", ".", "..") for ref in refs
    ):
        return True
    if refs and not all(_GIT_SAFE_COMMIT_REF_RE.match(ref) for ref in refs):
        return False
    if any(_is_no_patch_opt(arg) for arg in pre):
        return True
    if post and len(refs) == 1 and refs[0].upper() == "HEAD" and all(
        _is_explicit_file_pathspec(path) for path in post
    ):
        return True
    # Even a file-looking pathspec may name a directory in an older tree.
    return False


def _git_cat_file_is_safe_read(pre_dash_args: list[str]) -> bool:
    """Only allow ``git cat-file`` metadata queries (-t/-s/-e)."""
    opts = [arg.split("=", 1)[0].lower() for arg in pre_dash_args if arg.startswith("-")]
    if any(opt in _GIT_CAT_FILE_CONTENT_OPTS or opt.startswith("--batch") for opt in opts):
        return False
    return any(opt in _GIT_CAT_FILE_META_OPTS for opt in opts)


def _config_risk(global_args: list[str]) -> str:
    for i, flag in enumerate(global_args[1:], 1):
        if not flag.startswith("-c"):
            continue
        value = flag[2:] or (global_args[i + 1] if i + 1 < len(global_args) else "")
        key = _strip_surrounding_quotes(value).split("=", 1)[0].lower()
        if key not in _GIT_SAFE_CONFIG_KEYS:
            return f"git launch config: {key}"
    return ""


def _git_diff_risk(pre_dash_args: list[str]) -> str:
    if any(_git_is_no_index_option(arg) for arg in pre_dash_args):
        return "git diff --no-index compares untracked or ignored files"
    pre_operands = [arg for arg in pre_dash_args if not arg.startswith("-") or arg == "-"]
    has_meta = (
        any(_is_no_patch_opt(arg) for arg in pre_dash_args)
        and not _git_has_patch_option(pre_dash_args)
    )
    if has_meta:
        if len(pre_operands) > 1 and not any(".." in arg for arg in pre_operands):
            return "git diff may compare implicit no-index paths"
        return ""
    if any(
        arg.split("=", 1)[0].lower().startswith("--merge-b")
        and "--merge-base".startswith(arg.split("=", 1)[0].lower())
        for arg in pre_dash_args
    ):
        return "git diff --merge-base compares against a historical commit"
    if not pre_operands:
        return ""
    if len(pre_operands) == 1 and pre_operands[0].upper() == "HEAD":
        return ""
    return "git diff may compare historical trees or implicit no-index paths"


def _git_grep_risk(pre_dash_args: list[str]) -> str:
    has_explicit_pattern = False
    operands: list[str] = []
    i = 0
    while i < len(pre_dash_args):
        arg = pre_dash_args[i]
        if arg == "-" or not arg.startswith("-"):
            operands.append(arg)
            i += 1
            continue
        if arg.startswith("--"):
            name = arg.split("=", 1)[0].lower()
            has_eq = "=" in arg
            if name == "--file":
                return "git grep --file reads patterns from a file"
            if name == "--regexp":
                has_explicit_pattern = True
                i += 1 if has_eq else 2
                continue
            if name in _GIT_GREP_VALUE_LONG_OPTS and not has_eq:
                i += 2
                continue
            i += 1
            continue
        cluster = arg[1:]
        consumed_next = False
        for pos, ch in enumerate(cluster):
            if ch == "f":
                return "git grep -f reads patterns from a file"
            if ch == "e":
                has_explicit_pattern = True
                if pos == len(cluster) - 1:
                    consumed_next = True
                break
            if ch in ("A", "B", "C", "m"):
                if pos == len(cluster) - 1:
                    consumed_next = True
                break
        i += 2 if consumed_next else 1
    extra = operands if has_explicit_pattern else operands[1:]
    if any(not _is_unambiguous_path_operand(item) for item in extra):
        return "git grep may search a historical tree"
    return ""


def _output_risk(subcmd: str, raw_args: list[str], pre_dash_args: list[str]) -> str:
    # `--output[=file]` makes log/diff/show write a file; after `--` it is a path.
    if any(arg.split("=", 1)[0] == "--output" for arg in pre_dash_args):
        return "git output option writes a file"
    # JB-132/133/181/183/184: refuse unredacted patch/blob/historical dumps in read-only shell git.
    if subcmd == "log" and _git_has_patch_option(pre_dash_args):
        return "git log patch output can print unchecked file contents"
    if subcmd == "diff":
        return _git_diff_risk(pre_dash_args)
    if subcmd == "grep":
        return _git_grep_risk(pre_dash_args)
    return ""


def _object_risk(subcmd: str, raw_args: list[str], pre_dash_args: list[str]) -> str:
    if subcmd == "show" and not _git_show_is_safe_read(raw_args):
        return "git show can print unchecked blob or commit patch contents"
    if subcmd == "cat-file" and not _git_cat_file_is_safe_read(pre_dash_args):
        return "git cat-file can print unchecked blob contents"
    return ""


def classify_git_command_decision(
    argv: list[str],
    *,
    read_subcommands: frozenset[str] = _GIT_READ_SUBCOMMANDS,
    write_subcommands: frozenset[str] = _GIT_WRITE_SUBCOMMANDS,
) -> tuple[bool, str]:
    """Return ``(allowed, reason)`` for a git argv."""
    resolved = skip_git_global_options(argv)
    global_args = argv[:resolved[1]] if resolved else argv
    risk = _config_risk(global_args)
    if risk:
        return False, risk
    if resolved is None:
        return False, "no git subcommand found"
    subcmd, index = resolved
    raw_args = [_strip_surrounding_quotes(token) for token in argv[index + 1 :]]
    args = [token.lower() for token in raw_args]
    pre_dash_args = raw_args[: raw_args.index("--")] if "--" in raw_args else raw_args
    risk = _output_risk(subcmd, raw_args, pre_dash_args) or _object_risk(
        subcmd, raw_args, pre_dash_args,
    )
    if risk:
        return False, risk
    read_only = subcmd in read_subcommands or subcmd in {"show", "cat-file"}
    read_only = read_only or (
        subcmd in _GIT_READ_ARGUMENTS
        and all(arg in _GIT_READ_ARGUMENTS[subcmd] for arg in args)
    )
    read_only = read_only or (subcmd == "stash" and args == ["list"]) or (
        subcmd == "worktree" and args[:1] == ["list"] and set(args) <= _GIT_WORKTREE_LIST
    )
    read_only = read_only or (
        subcmd == "config"
        and bool(args)
        and (
            (args[0] in {"--get", "--get-all"} and len(args) >= _MIN_GIT_CONFIG_GET_ARGS)
            or (args[0] in {"--list", "-l"} and len(args) == 1)
        )
    )
    if read_only:
        return True, f"git read subcommand: {subcmd}"
    known_write = subcmd in write_subcommands
    return False, f"{'git write' if known_write else 'unknown git'} subcommand: {subcmd}"
