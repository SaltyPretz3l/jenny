"""Fail-closed command classifier for shell tool hardening.

Classifies shell commands into allowed / needs_approval / blocked tiers from
the words the program receives and curated allowlists.  No full bash AST parser —
unknown commands default to NEEDS_APPROVAL, never ALLOWED.

The general classifier is feature-gated behind ``FEATURE_SHELL_SECURITY``.
The destructive-command detector is always active at the approval seam.

Threat model
------------
This classifier is the *first* of three defence layers; downstream layers
(approval UI + workspace-root containment + subprocess hygiene) must also
hold for a command to cause damage.

What it blocks outright:
    - Literal destructive substrings (``rm -rf /``, ``mkfs``, fork bombs,
      disk-device redirects).  Substring match, lowercased, fail-closed.

What it routes to NEEDS_APPROVAL:
    - Executables not in the curated SAFE list, regardless of args.
    - Pipe-to-shell patterns (``| bash``, ``| sh``, ``| python``, ``| node``,
      ``| powershell``, ``| pwsh``, ``| zsh``, ``| ksh``) — classic remote
      exec idioms ``curl … | bash`` / ``wget … | sh``.
    - Encoded-payload decoders (``base64 -d``, ``xxd -r``,
      ``powershell -EncodedCommand``, ``powershell -enc``) — whether piped
      or standalone, these signal an opaque payload.
    - Compound commands where any segment falls into NEEDS_APPROVAL.

What it does NOT attempt:
    - Full bash AST parsing.  ``eval``, ``$()``, backticks, process
      substitution, heredocs, and shell functions are not introspected.
    - Every encoding variant.  Only the most common decoder-to-shell
      idioms are flagged; custom packers, gzip-pipe tricks, or
      character-code reconstruction are accepted risks mitigated by the
      unknown-executable NEEDS_APPROVAL default.
    - Runtime env-var expansion.  ``$MALICIOUS_CMD`` is classified as the
      literal string, not as whatever it might expand to at exec time.
    - Filesystem containment.  Path safety is enforced separately by the
      ``workspace.require_root()`` guard in filesystem builtins.
    - Network isolation.  Fetchers like ``curl`` / ``wget`` route through
      approval; any stronger egress policy is enforced by higher-level tool
      controls.

Upgrade posture: the classifier is conservative on purpose.  Prefer
routing to NEEDS_APPROVAL over adding entries to SAFE_EXECUTABLES.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass, replace
from enum import Enum

from sidecar.ai import feature_flags as _feature_flags
from sidecar.ai.tools.builtins.shell_command_split import split_compound_command
from sidecar.ai.tools.builtins.shell_security_tokens import (
    _SCRIPT_SUFFIXES,
    _argv_readings,
    _has_truncating_redirect,
    _interpreter_payload,
    _path_basename,
    _pathed_or_script_executable,
    _split_powershell_commands,
    _strip_surrounding_quotes,
)
from sidecar.ai.tools.builtins.shell_words import (
    ShellWords,
    brace_lists_overflow,
    loose_value,
    shell_text,
    shell_word_readings,
    uses_cmd,
)

FEATURE_STRICT_AUTO_RUN = _feature_flags.FEATURE_STRICT_AUTO_RUN

# ── Classification types ──────────────────────────────────────────────


class CommandVerdict(Enum):
    ALLOWED = "allowed"
    NEEDS_APPROVAL = "needs_approval"
    BLOCKED = "blocked"


@dataclass(frozen=True)
class ClassificationResult:
    verdict: CommandVerdict
    reason: str
    executable: str
    raw_command: str


# ── Lists ─────────────────────────────────────────────────────────────

# A system command counts only at command position (start of the string or of
# a compound segment, optionally behind sudo): `git commit -m "fix reboot loop"`
# and `git log --format %H` are ordinary work, not a reboot or a disk format.
_COMMAND_POSITION = r"(?:^|[;&|(]\s*)(?:sudo\s+)?"
_BLOCKED_PATTERN_RULES: tuple[tuple[str, re.Pattern[str]], ...] = (
    # `rm -rf /` (or `/*`) anywhere, but not `rm -rf /tmp/x`: the root slash
    # must be the whole target.
    ("rm -rf /", re.compile(r"\brm\s+-(?:rf|fr)\s+/(?:\*|\s|$)", re.IGNORECASE)),
    ("del /f /s /q", re.compile(_COMMAND_POSITION + r"del\s+/f\s+/s\s+/q\b", re.IGNORECASE)),
    ("format ", re.compile(_COMMAND_POSITION + r"format\s+[A-Za-z]:", re.IGNORECASE)),
    ("mkfs", re.compile(_COMMAND_POSITION + r"mkfs(?:\.\w+)?\b", re.IGNORECASE)),
    ("shutdown ", re.compile(_COMMAND_POSITION + r"shutdown\s+", re.IGNORECASE)),
    ("reboot", re.compile(_COMMAND_POSITION + r"reboot\b", re.IGNORECASE)),
    (":(){:|:&};:", re.compile(re.escape(":(){:|:&};:"), re.IGNORECASE)),
    ("> /dev/sda", re.compile(r">\s*/dev/sda\b", re.IGNORECASE)),
)

# Command substitution runs an arbitrary inner command before the outer one is
# even considered, so `echo $(rm -rf x)` must never ride a safe executable's
# ALLOWED verdict. Backticks are PowerShell's escape character, so there only
# `$(` counts; process substitution `<(`/`>(` is POSIX-only.
_POSIX_COMMAND_SUBSTITUTION_RE = re.compile(r"\$\(|`|<\(|>\(")
_POWERSHELL_COMMAND_SUBSTITUTION_RE = re.compile(r"\$\(")

_SHELL_EXECUTABLE_RE = r"(?:bash|sh|zsh|ksh|dash|csh|tcsh|fish)"

# Pipe-to-shell idioms: `| bash`, `| sh`, `| python`, `| node`, `| powershell`, etc.
# The shell name may be pathed (`/bin/sh`) or suffixed (`.exe`); we allow either.
_PIPE_TO_SHELL_RE = re.compile(
    r"\|\s*(?:[\w./\\-]*[/\\])?"
    rf"{_SHELL_EXECUTABLE_RE}(?:\.exe)?\b"
    r"|\|\s*(?:[\w./\\-]*[/\\])?busybox(?:\.exe)?\s+"
    rf"{_SHELL_EXECUTABLE_RE}(?:\.exe)?\b"
    r"|\|\s*(?:[\w./\\-]*[/\\])?(?:python[23]?|node|pwsh|powershell)"
    r"(?:\.exe)?\b",
    re.IGNORECASE,
)

_SHELL_EXEC_RE = re.compile(
    rf"\b(?:[\w./\\-]*[/\\])?{_SHELL_EXECUTABLE_RE}(?:\.exe)?\s+-c\b"
    r"|\bxargs\b[^|;&]*\b(?:[\w./\\-]*[/\\])?"
    rf"{_SHELL_EXECUTABLE_RE}(?:\.exe)?\s+-c\b"
    r"|\beval\s+"
    r"|(?:^|[;&|]\s*)(?:source|\.)\s+"
    r"|>\s*\(\s*(?:[\w./\\-]*[/\\])?"
    rf"{_SHELL_EXECUTABLE_RE}(?:\.exe)?\b",
    re.IGNORECASE,
)

# Encoded-payload decoders: base64 -d, xxd -r, powershell -EncodedCommand / -enc.
_ENCODED_EXEC_RE = re.compile(
    r"\bbase64\s+(?:--decode\b|-d\b|-D\b)"
    r"|\bxxd\s+(?:-r\b|--revert\b)"
    r"|\bpowershell(?:\.exe)?\b[^|;&]*?\s-(?:e|enc|encodedcommand)\b"
    r"|\bpwsh(?:\.exe)?\b[^|;&]*?\s-(?:e|enc|encodedcommand)\b",
    re.IGNORECASE,
)

SAFE_EXECUTABLES: frozenset[str] = frozenset(
    {
        # filesystem / info
        "ls",
        "dir",
        "cat",
        "head",
        "tail",
        "wc",
        "sort",
        "uniq",
        "find",
        "which",
        "where",
        "echo",
        "printf",
        "date",
        "whoami",
        "hostname",
        "pwd",
        "env",
        "type",
        "file",
        "stat",
        "du",
        "df",
        "uname",
        "true",
        "false",
        # text processing
        "grep",
        "rg",
        "ag",
        "sed",
        "awk",
        "tr",
        "cut",
        "paste",
        "jq",
        # archive tools write or delete files (`tar -x`, `zip`, `gzip` removes
        # the original) and `yq -i` edits in place: they need approval.
        # misc safe
        "diff",
        "basename",
        "dirname",
        "realpath",
        "test",
        "[",
    }
)

APPROVAL_REQUIRED_EXECUTABLES: frozenset[str] = frozenset(
    {
        "rm",
        "rmdir",
        "del",
        "sudo",
        "su",
        "chmod",
        "chown",
        "node",
        "npm",
        "npx",
        "yarn",
        "pnpm",
        "python",
        "python3",
        "pip",
        "pip3",
        "cargo",
        "rustc",
        "go",
        "make",
        "cmake",
        "gcc",
        "g++",
        "javac",
        "java",
        "dotnet",
        "mvn",
        "gradle",
        "curl",
        "wget",
        "patch",
        "tee",
        "kill",
        "killall",
        "pkill",
        "docker",
        "kubectl",
        "terraform",
        "ssh",
        "scp",
        "rsync",
        "apt",
        "apt-get",
        "yum",
        "dnf",
        "brew",
        "choco",
        "winget",
        "xargs",
    }
)

DESTRUCTIVE_EXECUTABLES: frozenset[str] = frozenset(
    {
        "rm",
        "rmdir",
        "rd",
        "del",
        "erase",
        "move",
        "mv",
        "format",
        "mkfs",
        "shred",
        "truncate",
        "dd",
    }
)

_SHELL_TEMP_SCRIPT_LANGUAGES: frozenset[str] = frozenset(
    {"", "cmd", "sh", "powershell"}
)
_POWERSHELL_DESTRUCTIVE_COMMANDS: dict[str, str] = {
    "remove-item": "Remove-Item",
    "ri": "ri",
    "rm": "rm",
    "rd": "rd",
    "del": "del",
    "erase": "erase",
    "set-content": "Set-Content",
    "out-file": "Out-File",
    "clear-item": "Clear-Item",
    "clear-content": "Clear-Content",
    "move-item": "Move-Item",
    "mi": "mi",
}
_INTERPRETER_EXECUTABLES: frozenset[str] = frozenset(
    {"cmd", "powershell", "pwsh", "bash", "sh", "dash", "zsh", "wsl"}
)
_SCRIPT_ARGUMENT_LAUNCHERS: frozenset[str] = frozenset(
    _INTERPRETER_EXECUTABLES | {"call", "start"}
)
_ENVIRONMENT_VARIABLE_RE = re.compile(r"%[A-Za-z_][A-Za-z0-9_]*%")
_MAX_INTERPRETER_UNWRAP_DEPTH = 2
_GIT_READ_SUBCOMMANDS = frozenset({
    "status", "log", "diff", "rev-parse", "ls-files", "ls-tree",
    "blame", "describe", "shortlog", "merge-base", "grep",
})
# Git verbs known to mutate the repository. Every verb outside the read-only
# allowlist above needs approval; this set only sharpens the reason text.
_GIT_WRITE_SUBCOMMANDS = frozenset({
    "commit", "push", "branch", "merge", "rebase", "reset", "checkout", "switch",
    "pull", "fetch", "cherry-pick", "revert", "clean", "rm", "mv", "add", "restore",
    "stash", "config", "submodule", "worktree", "gc", "prune", "am", "apply",
    "format-patch", "tag", "remote", "init", "clone",
})
# Wrappers that run their trailing argv as a new command.
_WRAPPER_EXECUTABLES: frozenset[str] = frozenset({
    "sudo", "doas", "env", "nohup", "time", "command", "exec", "timeout", "nice",
    "ionice", "stdbuf", "busybox", "builtin", "setsid", "chrt", "caffeinate",
})
# Shell grouping and keyword tokens that precede a command in a segment.
_GROUPING_PREFIX_TOKENS: frozenset[str] = frozenset({
    "(", "{", "!", "then", "do", "else", "elif", "if", "while", "until",
})
# `del/q`, `@del`, `,del`: cmd.exe ends or starts a name of its own there.
_GLUED_HEAD_RE = re.compile(r"[@,;=]*([A-Za-z]+)([/,;=].*)?", re.DOTALL)
_GLUED_HEAD_NAMES: frozenset[str] = frozenset(
    DESTRUCTIVE_EXECUTABLES | _INTERPRETER_EXECUTABLES | {"call", "start"}
)
_CMD_CARET_WORD_ESCAPE_RE = re.compile(r"\^[A-Za-z]")
_START_COMMAND_RE = re.compile(r'^\s*start(?:\.exe)?(?:\s|$)', re.IGNORECASE)
_POWERSHELL_OPAQUE_SYNTAX_RE = re.compile(
    r"&\s*\(|(?:^|[\s;|&])\.\s+\(|\[scriptblock\]\s*::\s*create\b",
    re.IGNORECASE,
)
_OPAQUE_CARET = "opaque:caret-escape"
_OPAQUE_QUOTING = "opaque:quoting"
_OPAQUE_START = "opaque:start"
_OPAQUE_POWERSHELL = "opaque:powershell-eval"

# ── Helpers ───────────────────────────────────────────────────────────


def _executable_name(raw: str) -> str:
    """Extract the bare executable name from a possibly-pathed token."""
    raw = _path_basename(loose_value(raw))
    # strip common extensions
    for ext in (".exe", *_SCRIPT_SUFFIXES):
        if raw.lower().endswith(ext):
            raw = raw[: -len(ext)]
            break
    return raw.lower()


def shell_command_for_tool(
    descriptor_name: str,
    arguments: Mapping[str, object],
) -> str | None:
    """Return shell source carried by a shell-capable tool call, if applicable."""
    if descriptor_name == "run_temp_script":
        if "language" in arguments:
            language = arguments.get("language")
            if (
                isinstance(language, str)
                and language.strip().lower() not in _SHELL_TEMP_SCRIPT_LANGUAGES
            ):
                return None
        argument_name = "script"
    elif descriptor_name in {"run_command", "monitor"}:
        argument_name = "command"
    else:
        return None

    raw_command = arguments.get(argument_name)
    if not isinstance(raw_command, str) or not raw_command.strip():
        return None
    return raw_command


def shell_command_uses_powershell(
    descriptor_name: str,
    arguments: Mapping[str, object],
) -> bool:
    """Return whether extracted shell source executes with PowerShell grammar."""
    language = arguments.get("language")
    return (
        descriptor_name == "run_temp_script"
        and isinstance(language, str)
        and language.strip().lower() in {"powershell", "pwsh"}
    )


def skip_git_global_options(argv: list[str]) -> tuple[str, int] | None:
    """Lazy wrapper so ``shell_git_security`` stays off the sidecar boot import graph."""
    from sidecar.ai.tools.builtins.shell_git_security import (
        skip_git_global_options as _resolve_git_subcommand,
    )

    return _resolve_git_subcommand(argv)


_skip_git_global_options = skip_git_global_options


def _classify_git_command(
    argv: list[str],
    raw_command: str,
) -> ClassificationResult:
    """Classify a git command by its subcommand."""
    from sidecar.ai.tools.builtins.shell_git_security import classify_git_command_decision

    allowed, reason = classify_git_command_decision(
        argv,
        read_subcommands=_GIT_READ_SUBCOMMANDS,
        write_subcommands=_GIT_WRITE_SUBCOMMANDS,
    )
    return ClassificationResult(
        CommandVerdict.ALLOWED if allowed else CommandVerdict.NEEDS_APPROVAL,
        reason,
        "git",
        raw_command,
    )


def _classify_single(command: str, *, powershell: bool = False) -> ClassificationResult:
    """Classify a single (non-compound) command string by its strictest reading."""
    readings = shell_word_readings(command, powershell=powershell)
    if not readings or brace_lists_overflow(command, powershell=powershell):
        return ClassificationResult(
            CommandVerdict.NEEDS_APPROVAL,
            "unparseable command",
            "",
            command,
        )
    results = [_classify_words(words, command, powershell=powershell) for words in readings]
    return max(results, key=lambda result: _VERDICT_SEVERITY[result.verdict])


def _classify_words(
    words: ShellWords, command: str, *, powershell: bool
) -> ClassificationResult:
    argv = words.values
    if not argv:
        return ClassificationResult(
            CommandVerdict.BLOCKED,
            "empty command",
            "",
            command,
        )

    exe = _executable_name(argv[0])

    pathed_reason = _pathed_or_script_executable(argv[0]) or _pathed_or_script_executable(
        words.raw[0]
    )
    if pathed_reason is not None:
        return ClassificationResult(
            CommandVerdict.NEEDS_APPROVAL,
            pathed_reason,
            exe,
            command,
        )

    if _has_truncating_redirect(command, powershell=powershell, sensitive_only=False):
        return ClassificationResult(
            CommandVerdict.NEEDS_APPROVAL, "output overwrite redirect", exe, command)
    # Imported on use: the sidecar's boot import graph stays without them.
    from sidecar.ai.tools.builtins.shell_argument_guards import safe_executable_argument_guard
    from sidecar.ai.tools.builtins.shell_read_extras import read_extra_verdict

    extra = read_extra_verdict(exe, argv, powershell=powershell)
    if extra is not None:
        verdict = CommandVerdict.ALLOWED if extra[0] else CommandVerdict.NEEDS_APPROVAL
        return ClassificationResult(verdict, extra[1], exe, command)

    # git gets its own sub-classifier
    if exe == "git":
        return _classify_git_command(argv, command)

    if exe in APPROVAL_REQUIRED_EXECUTABLES:
        return ClassificationResult(
            CommandVerdict.NEEDS_APPROVAL,
            f"executable requires approval: {exe}",
            exe,
            command,
        )
    guard_reason = safe_executable_argument_guard(exe, argv[1:], powershell=powershell)
    if guard_reason is not None:
        return ClassificationResult(
            CommandVerdict.NEEDS_APPROVAL,
            guard_reason,
            exe,
            command,
        )
    if exe in SAFE_EXECUTABLES:
        # `env` alone lists variables; with arguments it launches a program.
        env_launch = exe == "env" and len(argv) > 1
        return ClassificationResult(
            CommandVerdict.NEEDS_APPROVAL if env_launch else CommandVerdict.ALLOWED,
            "env launches a program" if env_launch else f"known safe executable: {exe}",
            exe,
            command,
        )
    return ClassificationResult(
        CommandVerdict.NEEDS_APPROVAL, f"unknown executable: {exe}", exe, command)


def _destructive_git_use(argv: list[str], lowered: list[str]) -> str | None:
    resolved = _skip_git_global_options(argv)
    if resolved is not None:
        return _destructive_git_subcommand(resolved[0], lowered[resolved[1] + 1 :])
    # An option git has and this reader does not know: any later word may be the subcommand.
    for index, word in enumerate(lowered[1:], start=1):
        reason = _destructive_git_subcommand(word, lowered[index + 1 :])
        if reason is not None:
            return reason
    return None


def _destructive_git_subcommand(subcommand: str, args: list[str]) -> str | None:
    if subcommand == "clean" and not {"--help", "-n", "--dry-run"}.intersection(args):
        return "git clean"
    if subcommand == "reset" and "--hard" in args:
        return "git reset --hard"
    if subcommand == "checkout" and "--" in args and args.index("--") + 1 < len(args):
        return "git checkout --"
    if subcommand == "restore" and ("--staged" not in args or "--worktree" in args):
        return "git restore"
    recursive = any(
        token in {"-r", "--recursive"}
        or (token.startswith("-") and not token.startswith("--") and "r" in token[1:])
        for token in args
    )
    if subcommand == "rm" and "--cached" in args and recursive:
        return "git rm -r --cached"
    return None


def _destructive_safe_executable_use(executable: str, argv: list[str]) -> str | None:
    lowered = [token.lower() for token in argv]
    if executable == "find":
        if "-delete" in lowered[1:]:
            return "find -delete"
        for index, token in enumerate(lowered[1:], start=1):
            if token in {"-exec", "-execdir"} and index + 1 < len(argv):
                nested_executable = _executable_name(argv[index + 1])
                if nested_executable in DESTRUCTIVE_EXECUTABLES:
                    return f"find {token} {nested_executable}"
    if executable == "sed":
        from sidecar.ai.tools.builtins.shell_argument_guards import sed_edits_in_place

        if sed_edits_in_place(argv[1:]):
            return "sed -i"
    if executable == "git":
        return _destructive_git_use(argv, lowered)
    if executable == "robocopy" and {"/mir", "/purge"}.intersection(lowered[1:]):
        return "robocopy mirror/purge"
    return None


def _script_invocation_token(raw_executable: str) -> str | None:
    basename = _path_basename(raw_executable).lower()
    if basename.endswith(_SCRIPT_SUFFIXES):
        return f"script:{basename}"
    return None


def _script_argument_token(executable: str, argv: list[str]) -> str | None:
    if executable not in _SCRIPT_ARGUMENT_LAUNCHERS:
        return None
    if executable == "start" or (
        executable in _INTERPRETER_EXECUTABLES
        and _interpreter_payload(argv, executable) is not None
    ):
        return None
    for token in argv[1:]:
        script_token = _script_invocation_token(token)
        if script_token is not None:
            return script_token
    return None


def _start_payload(argv: list[str]) -> tuple[str | None, bool]:
    index = 1
    title_seen = False
    while index < len(argv):
        token = argv[index].strip()
        lowered = _strip_surrounding_quotes(token).lower()
        if not title_seen and token.startswith('"'):
            title_seen = True
            index += 1
        elif lowered in {"/b", "/wait", "/min", "/max"}:
            index += 1
        elif lowered == "/d":
            if index + 1 >= len(argv):
                return None, True
            index += 2
        elif lowered.startswith("/"):
            return None, True
        else:
            break
    remainder = _strip_surrounding_quotes(" ".join(argv[index:]).strip())
    # A quote left open: what the started program receives cannot be told.
    return (remainder or None, remainder.count('"') % 2 == 1)


def _xargs_destructive_payload(
    argv: list[str],
    *,
    depth: int,
) -> str | None:
    if depth >= _MAX_INTERPRETER_UNWRAP_DEPTH:
        return "xargs"
    for index, token in enumerate(argv[1:], start=1):
        nested_executable = _executable_name(token)
        if nested_executable not in DESTRUCTIVE_EXECUTABLES | _INTERPRETER_EXECUTABLES:
            continue
        match = _find_destructive(
            " ".join(argv[index:]),
            depth=depth + 1,
            powershell=False,
        )
        if match is not None:
            return match
    return None


def _environment_interpreter_match(argv: list[str], *, depth: int) -> str | None:
    if not _ENVIRONMENT_VARIABLE_RE.search(_strip_surrounding_quotes(argv[0])):
        return None
    payload = _interpreter_payload(argv, "cmd")
    remainder = payload[1] if payload is not None else " ".join(argv[1:]).strip()
    if depth < _MAX_INTERPRETER_UNWRAP_DEPTH and remainder:
        match = _find_destructive(remainder, depth=depth + 1, powershell=False)
        if match is not None:
            return match
    return "environment interpreter"


def _interpreter_match(executable: str, argv: list[str], *, depth: int) -> str | None:
    if executable not in _INTERPRETER_EXECUTABLES:
        return None
    payload = _interpreter_payload(argv, executable)
    if payload is None:
        return None
    switch, remainder, decode_failed = payload
    if executable in {"powershell", "pwsh"} and switch == "-EncodedCommand":
        return _OPAQUE_POWERSHELL
    if executable == "cmd" and _CMD_CARET_WORD_ESCAPE_RE.search(remainder):
        return _OPAQUE_CARET
    if decode_failed:
        return f"{executable} -EncodedCommand"
    if depth >= _MAX_INTERPRETER_UNWRAP_DEPTH:
        return f"{executable} {switch}"
    return _find_destructive(
        remainder,
        depth=depth + 1,
        powershell=executable in {"powershell", "pwsh"},
    )


def _launcher_match(executable: str, argv: list[str], *, depth: int) -> str | None:
    if executable == "xargs":
        return _xargs_destructive_payload(argv, depth=depth)
    if executable != "start":
        return None
    remainder, opaque = _start_payload(argv)
    if opaque:
        return _OPAQUE_START
    if remainder is None:
        return None
    if depth >= _MAX_INTERPRETER_UNWRAP_DEPTH:
        return "start"
    return _find_destructive(remainder, depth=depth + 1, powershell=False)


def _strip_grouping_prefix(argv: list[str]) -> list[str]:
    """Drop shell grouping and control keywords that precede the real command.

    ``(rm -rf x)``, ``{ rm -rf x; }`` and ``if true; then rm x; fi`` split into
    segments whose first token is a paren, a brace or a keyword; the command
    the shell runs starts after them.
    """
    tokens = list(argv)
    while tokens:
        head = tokens[0]
        stripped = head.lstrip("({!")
        if stripped != head:
            if stripped:
                tokens[0] = stripped
            else:
                tokens.pop(0)
            continue
        if head.lower() in _GROUPING_PREFIX_TOKENS:
            tokens.pop(0)
            continue
        break
    if tokens:
        tokens[-1] = tokens[-1].rstrip(")}") or tokens[-1]
    return tokens


def _wrapper_match(executable: str, argv: list[str], *, depth: int) -> str | None:
    """Look through ``sudo``/``env``/``nohup``-style wrappers at the wrapped command."""
    if executable not in _WRAPPER_EXECUTABLES:
        return None
    if depth >= _MAX_INTERPRETER_UNWRAP_DEPTH:
        return executable
    for index, token in enumerate(argv[1:], start=1):
        nested_executable = _executable_name(token)
        if nested_executable not in (
            DESTRUCTIVE_EXECUTABLES | _INTERPRETER_EXECUTABLES | _WRAPPER_EXECUTABLES
        ):
            continue
        match = _find_destructive(
            " ".join(argv[index:]),
            depth=depth + 1,
            powershell=False,
        )
        if match is not None:
            return match
    return None


def _split_glued_head(argv: list[str]) -> list[str]:
    """cmd.exe runs ``del/q x``, ``@del x`` and ``cmd/c del x``: the name ends at the switch."""
    head = _GLUED_HEAD_RE.fullmatch(loose_value(argv[0])) if argv else None
    if head is None or head[1].lower() not in _GLUED_HEAD_NAMES:
        return argv
    return [head[1], *([head[2]] if head[2] else []), *argv[1:]]


def _find_destructive_segment(segment: str, *, depth: int, powershell: bool) -> str | None:
    """The match of any way the segment's words may be read."""
    for argv in _argv_readings(segment, powershell=powershell):
        match = _find_destructive_argv(argv, segment, depth=depth, powershell=powershell)
        if match is not None:
            return match
    return _OPAQUE_QUOTING if brace_lists_overflow(segment, powershell=powershell) else None


def _find_destructive_argv(
    argv: list[str], segment: str, *, depth: int, powershell: bool
) -> str | None:
    argv = _strip_grouping_prefix(argv)
    if uses_cmd(powershell=powershell):
        argv = _split_glued_head(argv)
    if not argv:
        return _OPAQUE_START if _START_COMMAND_RE.match(segment) else None
    environment_match = _environment_interpreter_match(argv, depth=depth)
    if environment_match is not None:
        return environment_match
    executable = _executable_name(argv[0])
    if powershell and (
        executable in {"invoke-expression", "iex"}
        or (
            executable == "invoke-command"
            and re.search(r"\s-scriptblock\s+(?!\{)\S", segment, re.IGNORECASE)
        )
    ):
        return _OPAQUE_POWERSHELL
    if powershell and executable in _POWERSHELL_DESTRUCTIVE_COMMANDS:
        return _POWERSHELL_DESTRUCTIVE_COMMANDS[executable]
    if executable in DESTRUCTIVE_EXECUTABLES:
        return executable
    nested_match = _interpreter_match(executable, argv, depth=depth)
    if nested_match is not None:
        return nested_match
    launcher_match = _launcher_match(executable, argv, depth=depth)
    if launcher_match is not None:
        return launcher_match
    wrapper_match = _wrapper_match(executable, argv, depth=depth)
    if wrapper_match is not None:
        return wrapper_match
    destructive_use = _destructive_safe_executable_use(executable, list(map(loose_value, argv)))
    if destructive_use is not None:
        return destructive_use
    script_token = _script_invocation_token(argv[0]) or _script_argument_token(executable, argv)
    if script_token is not None:
        return script_token
    return ">" if _has_truncating_redirect(segment, powershell=powershell) else None


def _find_destructive(
    command: str,
    *,
    depth: int,
    powershell: bool,
) -> str | None:
    if powershell and _POWERSHELL_OPAQUE_SYNTAX_RE.search(command):
        return _OPAQUE_POWERSHELL
    text = shell_text(command, powershell=powershell)
    if text is None:
        return _OPAQUE_QUOTING
    command = text
    segments = (
        _split_powershell_commands(command)
        if powershell
        else split_compound_command(command)
    )
    for segment in segments:
        match = _find_destructive_segment(segment, depth=depth, powershell=powershell)
        if match is not None:
            return match
    return None


# ── Verdict ordering for compound commands ────────────────────────────

def find_blocked_pattern(command: str) -> str | None:
    """Return the canonical blocked pattern matched by *command*, if any."""
    for pattern, regex in _BLOCKED_PATTERN_RULES:
        if regex.search(command):
            return pattern
    return None


_VERDICT_SEVERITY = {
    CommandVerdict.ALLOWED: 0,
    CommandVerdict.NEEDS_APPROVAL: 1,
    CommandVerdict.BLOCKED: 2,
}


# ── Public API ────────────────────────────────────────────────────────


def find_destructive_executable(command: str, *, powershell: bool = False) -> str | None:
    """Return the first data-destroying command token in *command*, if any."""
    return _find_destructive(command, depth=0, powershell=powershell)


def classify_command(command: str, *, powershell: bool = False) -> ClassificationResult:
    """Classify *command* into allowed / needs_approval / blocked.

    Fail-closed: unknown commands default to ``NEEDS_APPROVAL``.
    Compound commands are split using the active platform's shell separators,
    and the most restrictive sub-verdict wins.
    """
    stripped = command.strip()
    if not stripped:
        return ClassificationResult(
            CommandVerdict.BLOCKED,
            "empty command",
            "",
            command,
        )
    text = shell_text(stripped, powershell=powershell)
    if text is None:
        return ClassificationResult(
            CommandVerdict.NEEDS_APPROVAL, "quoting that cannot be read", "", command)
    stripped = text

    # blocked-pattern scan on the raw string (before parsing)
    blocked_pattern = find_blocked_pattern(stripped)
    if blocked_pattern is not None:
        return ClassificationResult(
            CommandVerdict.BLOCKED,
            f"blocked pattern: {blocked_pattern}",
            "",
            command,
        )

    # Pipe-to-shell and encoded-command detection: force NEEDS_APPROVAL
    # regardless of how individual segments classify.
    if _PIPE_TO_SHELL_RE.search(stripped):
        return ClassificationResult(
            CommandVerdict.NEEDS_APPROVAL,
            "pipe-to-shell",
            "",
            command,
        )
    if _ENCODED_EXEC_RE.search(stripped):
        return ClassificationResult(
            CommandVerdict.NEEDS_APPROVAL,
            "encoded-command",
            "",
            command,
        )
    if _SHELL_EXEC_RE.search(stripped):
        return ClassificationResult(
            CommandVerdict.NEEDS_APPROVAL,
            "shell-exec",
            "",
            command,
        )
    substitution_re = (
        _POWERSHELL_COMMAND_SUBSTITUTION_RE if powershell else _POSIX_COMMAND_SUBSTITUTION_RE
    )
    if substitution_re.search(stripped):
        return ClassificationResult(
            CommandVerdict.NEEDS_APPROVAL,
            "command substitution",
            "",
            command,
        )

    segments = (
        _split_powershell_commands(stripped)
        if powershell
        else split_compound_command(stripped)
    )
    if len(segments) == 1:
        result = _classify_single(stripped, powershell=powershell)
        return replace(result, raw_command=command)

    worst: ClassificationResult | None = None
    for seg in segments:
        result = _classify_single(seg, powershell=powershell)
        if worst is None or _VERDICT_SEVERITY[result.verdict] > _VERDICT_SEVERITY[worst.verdict]:
            worst = result
        if result.verdict is CommandVerdict.BLOCKED:
            return result  # short-circuit

    assert worst is not None
    return ClassificationResult(
        worst.verdict,
        worst.reason,
        worst.executable,
        command,
    )
