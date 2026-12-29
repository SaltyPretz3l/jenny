"""What a writing helper may start (row 286 slice B), decided before any approval card.

A helper's worktree shares branches, stash, config and hooks with the project, so a Git command
that changes something reaches outside its copy (owner decision D4). ``classify_command`` decides
what only reads; a command that runs Git in a way it cannot read counts as changing. This keeps a
helper from an ordinary mistake, not from intent: a script that runs Git itself is not seen here,
only what it leaves in the project's Git settings (``sidecar/ai/routing/helper_git_guard.py``).
"""

from __future__ import annotations

import os
import re
from functools import lru_cache
from typing import Any

from sidecar.ai.tools.builtins.shell_command_split import split_compound_command
from sidecar.ai.tools.builtins.shell_security import (
    _ENCODED_EXEC_RE,
    _GIT_WRITE_SUBCOMMANDS,
    _INTERPRETER_EXECUTABLES,
    _PIPE_TO_SHELL_RE,
    _POSIX_COMMAND_SUBSTITUTION_RE,
    _SHELL_EXEC_RE,
    _WRAPPER_EXECUTABLES,
    CommandVerdict,
    _executable_name,
    _strip_grouping_prefix,
    classify_command,
    skip_git_global_options,
)
from sidecar.ai.tools.builtins.shell_security_tokens import (
    _argv_readings,
    _strip_surrounding_quotes,
)
from sidecar.ai.tools.builtins.shell_words import shell_text

_PROGRAM_TOOLS = frozenset({
    "run_command", "run_temp_script", "monitor", "check_background_job", "stop_background_job",
    "check_monitor", "python_execute",
})
NO_COMMANDS = "a writing helper can use only file and git tools"
ONLY_FOREGROUND = (
    "a helper starts programs only with run_command, in the foreground; set timeout_seconds "
    "(at most 600) to fit"
)
GIT_CHANGES = (
    "a helper cannot run a Git command that changes something, or one that is not sure to only "
    "read, because its worktree shares branches, stash and settings with the project. Leave your "
    "edits uncommitted: the user merges them. To look something up, use the git tools or run a "
    "plain command such as git status on its own"
)
PLAIN_NAMES = (
    "this line works out a program or its arguments as it runs (a variable, $(...) or a pattern), "
    "so it cannot be told from a Git command that changes something. Write the names out plainly, "
    "or run the parts as separate commands"
)
_SPLIT = re.compile(r"[\s\"'`,;|&<>@()\[\]{}=]+")
_WRITES = _GIT_WRITE_SUBCOMMANDS | {
    "bisect", "checkout-index", "commit-tree", "fast-import", "filter-branch", "hook", "lfs",
    "maintenance", "notes", "pack-refs", "read-tree", "reflog", "repack", "replace",
    "sparse-checkout", "symbolic-ref", "update-index", "update-ref", "write-tree",
}
# Programs that run the words after them as a command of their own.
_RUNS_ITS_ARGUMENTS = _INTERPRETER_EXECUTABLES | _WRAPPER_EXECUTABLES | {
    "call", "flock", "for", "npx", "parallel", "start", "taskset", "watch", "winpty", "xargs",
}
# They give the program after them more arguments, which the line does not show (JB-686).
_ADDS_ARGUMENTS = frozenset({"parallel", "xargs"})
# Other programs' own commands that change the project's Git: its hooks, or the branch checked out.
# A release tool commits and tags, and a tag is the project's too.
_OTHER_CHANGES = re.compile(
    r"\bgh(?:\.exe)?\s+pr\s+checkout\b|\bpre-commit(?:\.exe)?\s+(?:un)?install\b"
    r"|\b(?:npm|pnpm|yarn)(?:\.cmd)?\s+version\s+(?![^;&|\n]{0,200}--(?:no-git-tag-version|json|help)\b)[\w-]"
    r"|(?:^|[;&|(]\s{0,9}|\bnpx\s{1,9}(?:(?:-y|--yes)\s{1,9})?)"
    r"(?:standard-version|release-it|semantic-release|cargo\s{1,9}release)(?=\s|$)", re.IGNORECASE)
_NULL_REDIRECT = re.compile(
    r"\s*(?:\d|&)?>{1,2}\s*(?:nul|/dev/null)(?=\s|$)|\s*2>&1", re.IGNORECASE)
_READS_ONLY = frozenset({("--version",), ("branch", "--show-current")})
# A program that is worked out as the line runs: a variable, a substitution or a pattern (JB-622).
_COMPUTED = re.compile(r"[$`*?\[]|%[^%\s]+%|![^!\s]+!")
_ASSIGNED = re.compile(r"(?:^|[\s;&|(\"])([A-Za-z_]\w*)\+?=")
_LEADING_ASSIGNMENT = re.compile(r"[A-Za-z_]\w*\+?=")
# Other ways a shell line gives a variable its value: a loop, `read` and the like (JB-641).
_LOOPED = re.compile(r"\b(?:for|select)\s+([A-Za-z_]\w*)")
_READ_IN = re.compile(r"\b(?:read|mapfile|readarray|getopts|printf\s+-v)\b([^;&|<>\n]*)")
# `$1` and `$@` have a value only after `set` or in a function.
_POSITIONAL = re.compile(r"\$\{?[\d@*]")
_FUNCTION = re.compile(r"\b\w+\s*\(\s*\)\s*(?=\{)")
_SETS = re.compile(r"\bset\s")
# cmd.exe's own loop, and its one-letter variable: `for %g in (gi) do %gt commit`, `%~ng`.
_CMD_LOOP = re.compile(r"\bfor\b[^\n]{0,200}?%[A-Za-z]\s+in\b", re.IGNORECASE)
_CMD_LOOP_VALUE = re.compile(r"%(?:~[^\s%]{0,20})?[A-Za-z]")
# A substitution whose text can name no program (`for i in $(seq 1 3)`), and what stands for it.
_HARMLESS = (
    (re.compile(r"\$\(\s*(?:nproc|seq(?:\s+(?:-w|-?\d+|\$\w+|\$\{\w+\})){1,4})\s*\)"), "1"),
    (re.compile(r"\$\(\s*pwd\s*\)"), "/pwd"),
)
_NUMBER_OR_RUNNER = re.compile(
    r"(?:\d+|(?:python|node|pytest|npm|npx|yarn|pnpm|cargo|make)[\d.]*)(?=[\s;&|)]|$)")
_HEREDOC = re.compile(r"(?<!<)<<(-?)\s*(['\"]?)([A-Za-z_]\w*)\2(?![\w'\"])")
_RUNS_ITS_INPUT = frozenset({"bash", "dash", "eval", "ksh", "parallel", "powershell", "pwsh", "sh",
                             "source", "ssh", "xargs", "zsh"})
# Of the programs above, those that are often given a loop's files: `for f in *.py; do python $f`.
_TAKES_FILES = frozenset({"for", "node", "perl", "php", "python", "python3", "ruby"})
_POWERSHELLS = frozenset({"powershell", "pwsh"})
_COMMAND_TEXT = re.compile(r"-[a-z]{0,8}c$")  # `bash -c`, `sh -ec`
# A program worked out from what the shell itself fills in, with no assignment to be seen:
# `${BASH_REMATCH[1]}`, `${PWD##*/}`, `$_`, `gi?` (JB-657). A whole variable of the environment,
# `$PYTHON` or `%PYTHON%`, was set before the line and may stand there.
_EXPANSION = re.compile(r"\$\{[^{}]*\}|\$\w+|%[^%\s]+%|![^!\s]+!")
_WHOLE_VARIABLE = re.compile(r"\$\{?([A-Za-z_]\w*)\}?|%(\w+)%")
_FILLED = "\0"
_SET_BY_SHELL = frozenset({"_", "bash_command", "cd", "coproc", "oldpwd", "pwd", "reply"})
_PATTERN = re.compile(r"[*?]|\[[^\[\]]+\]")
# Also set before the line, or no program at all: `$env:PYTHON`, `$env:CI="1"`, and PowerShell's
# `$?` and `$result.Count`.
_NO_PROGRAM = re.compile(
    r"\$\?|\$env:\w+(?:=.*)?|\$\{env:\w+\}|\$\w+(?:\.\w+)*\.(?!exe|cmd|bat|com)\w+",
    re.IGNORECASE | re.DOTALL)
_WITH_DEFAULT = re.compile(r"\$\{([A-Za-z_]\w*):?[-=]([\w./-]+)\}")  # `${PYTHON:-python}`
_MAX_NESTED = 3
_MAX_WRAPPERS = 16  # programs looked at in one line of wrappers; nobody writes more
# What a wrapper takes before the program it runs: `timeout -k 5 60 x`, `env A=1 x`.
_BEFORE_WRAPPED = re.compile(r"-|\d|[A-Za-z_]\w*\+?=")
_BEFORE_A_PROGRAM = frozenset({"do", "else", "call", "/c", "/k", "/r"})
# Programs that leave another one running when the command ends (JB-625). Windows ends a command's
# whole tree, but a program the shell starts for itself may leave it.
_OUTLIVING = frozenset({
    "batch", "daemonize", "disown", "nohup", "saps", "setsid", "start-process",
    "systemd-run", "tmux",
})
# Ordinary words too, so only where the program stands (JB-651).
_OUTLIVING_FIRST = frozenset({"at", "screen", "start"})
# Programs that hand a program to a service that runs it, by the words that do (JB-664).
_SERVICE_WORDS = {
    "launchctl": frozenset({"bootstrap", "enable", "kickstart", "load", "start", "submit"}),
    "net": frozenset({"start"}),
    "pg_ctl": frozenset({"restart", "start"}),
    "pm2": frozenset({"reload", "restart", "resurrect", "start"}),
    "sc": frozenset({"config", "create", "start"}),
    "service": frozenset({"restart", "start"}),
    "systemctl": frozenset({
        "edit", "enable", "isolate", "link", "reenable", "reload-or-restart", "restart", "start",
        "try-restart",
    }),
}
# These run the program after them, whatever it is.
# Their one-letter options that take the next word as a value; the others take none.
_TAKES_A_WORD = {
    "chrt": "DPT", "doas": "Cu", "env": "CSu", "exec": "a", "ionice": "Pcnpu", "nice": "n",
    "flock": "Ew", "stdbuf": "eio", "sudo": "CDRTUghprtu", "taskset": "", "time": "fo",
    "timeout": "ks", "watch": "n", "xargs": "EILPadns",
}
_WRAPS = _WRAPPER_EXECUTABLES | {
    "call", "cmd", "cross-env", "flock", "npx", "parallel", "taskset", "watch", "winpty", "xargs",
}
_SHELLS = frozenset({"bash", "dash", "ksh", "sh", "zsh"})
# A word that is quoted in part, `g"i"t`, or in several parts: the shell reads one plain word.
# cmd.exe knows no single quotes, but a shell it starts does, so both ways are read (JB-686).
_JOINED_WORDS = tuple(re.compile(rf"(?:[^\s&|;<>(){marks}]|{quoted})+") for marks, quoted in (
    ('"', '"[^"]*"'), ("\"'", "\"[^\"]*\"|'[^']*'"),
))
_QUOTE_IN_WORD = re.compile(r"(?<=\w)[\"'](?=\w)")
_WHOLLY_QUOTED = re.compile(r"\"[^\"]*\"|'[^']*'")
_QUOTED = re.compile(r"'[^']*'|\"(?:\\.|[^\"\\])*(\"|\\?$)", re.DOTALL)
# Where a `&` is no operator: `$((a & b))`, `${x/&/y}` and a comment.
_NO_OPERATORS = re.compile(r"\$\(\([^\n]{0,200}?\)\)|\$\{[^{}\n]*\}|(?:^|(?<=\s))#[^\n]*")
_IN_BACKGROUND = re.compile(r"(?<![&>|<\\])&(?![&>\d])")
# What runs a command in its text, and the word there that starts a program. Two searches, one after
# the other: as one pattern they would take quadratic time on a hostile line.
_STARTERS = tuple(tuple(re.compile(part, re.IGNORECASE) for part in pair) for pair in (
    (r"\b(?:cmd(?:\.exe)?|call|do|else|if)(?=\s)", r"[\s\"&|(]start\s"),
    (r"\b(?:powershell|pwsh)\b", r"[\s\"'&|;({](?:start-process|saps|start|invoke-wmimethod|iwmi|"
     r"invoke-cimmethod|icim|(?:enable|register|set|start)-scheduled(?:task|job)|add-jobtrigger|"
     r"(?:new|set|start|restart)-service)"
     r"\s|\[(?:system\.)?(?:management\.)?(?:wmiclass|managementclass)\]|\bsc\.exe\s|"
     r"\bdiagnostics\.process\]\s{0,9}::\s{0,9}start\b|\bwscript\.shell\b|\bshell\.application\b|"
     r"\bnew-object\s[^;|\n]{0,40}\bdiagnostics\.process\b|"
     r"\bwin32_process\b[^;|\n]{0,80}\.\s{0,9}create\s{0,9}\("),
    (r"\bwmic(?:\.exe)?\b", r"\scall\s+[\"']?create\b"),
    (r"\bschtasks(?:\.exe)?\b", r"\s//?(?:change|create|run)\b"),
    # A container, or a server that detaches itself.
    (r"\b(?:docker|podman)(?:-compose)?(?:\.exe)?(?=\s)",
     r"\sup\s(?:[^;&|\n]{0,200}\s)?(?:-d|--detach|--wait)(?=\s|$)|\sstart(?=\s|$)|\srun"
     r"(?:\s+-\S+(?:\s+[^\s-]\S*)?){0,20}?\s+(?:-(?:it?|ti?)?d(?:it?|ti?|p)?|--detach)(?=\s|$)"),
    (r"\bbrew\b", r"\sservices\s+(?:restart|run|start)\b"),
    (r"\bredis-server\b", r"\s--daemonize\s+yes\b"),
))
# Places whose programs start with the user's next sign-in, and what writes there (JB-693).
_AUTOSTART = re.compile(
    r"\bcurrentversion[\\/]+(?:policies[\\/]+explorer[\\/]+)?run(?:once(?:ex)?|services)?\b"
    r"|\bstart menu[\\/]+programs[\\/]+startup\b|\bshell:startup\b|\bconfig/autostart\b"
    r"|\blaunch(?:agents|daemons)\b|\bsystemd/(?:user|system)\b|\bwin32_startupcommand\b",
    re.IGNORECASE)
_WRITES_THERE = re.compile(
    r"\breg(?:\.exe)?\s+(?:add|copy|import|load|restore)\b"
    r"|\b(?:add|copy|move|new|out|set)-(?:content|file|item(?:property)?)\b"
    r"|(?:^|[\s;&|({\"'])(?:ac|copy|cp|cpi|install|ln|mi|mklink|move|mv|ni|robocopy|sc|si|sp|tee|xcopy)\s",
    re.IGNORECASE)
_REDIRECTED_TO = re.compile(r">\s*(\"[^\"]*\"|'[^']*'|[^\s&|;]+)")
_GOES_TO = re.compile(r"(?:^|[\s;&|({\"'])(?:cd|chdir|pushd|set-location|sl)\s", re.IGNORECASE)
_ONLY_TEXT = frozenset({"echo", "findstr", "grep", "rg", "type", "where", "which"})


def _writes_autostart(command: str) -> bool:
    """Whether a command that names such a place may write there, not only read or list it."""
    if _WRITES_THERE.search(command):
        return True
    targets = _REDIRECTED_TO.findall(_NULL_REDIRECT.sub(" ", command))
    return any(map(_AUTOSTART.search, targets)) or bool(targets and _GOES_TO.search(command))


def _names_git_program(word: str) -> bool:
    name = _executable_name(word)
    return name == "git" or name.startswith("git-")


def _starts_git(word: str) -> bool:
    """Whether *word* can be Git itself after a wrapper, not a project path such as ``src/git``."""
    name = _executable_name(word)
    if name == "git":
        return word.lower() in ("git", "git.exe", "git.cmd") or word.lower().endswith(".exe") or (
            word.startswith("/"))
    return name.startswith("git-") and name.removeprefix("git-") in _WRITES


def _changing_verb_follows(words: list[str]) -> bool:
    """Whether a changing verb is the first word after a Git name that is not an option."""
    for index, word in enumerate(words):
        if not _names_git_program(word):
            continue
        found = skip_git_global_options([word, *(part for part in words[index + 1:] if part)])
        if found is not None and found[0] in _WRITES:
            return True
    return False


def _wrapper_starts_git(words: list[str]) -> bool:
    """Whether a program that runs its arguments is given Git, or feeds it words of its own."""
    given = [word for word in words if word]
    if any(_executable_name(word) in _ADDS_ARGUMENTS for word in given) and any(
        _starts_git(given[at]) for at in _started(given)
    ):
        return True
    return any(_starts_git(word) and any(words[index + 1:]) for index, word in enumerate(words))


def _segment_changes_git(segment: str) -> bool:
    segment = segment.strip().lstrip("@")  # cmd.exe: do not print the command
    words = _SPLIT.split(segment)
    if not any(_names_git_program(word) for word in words):
        return False
    heads = [_strip_grouping_prefix(argv) for argv in _argv_readings(segment, powershell=False)]
    names = {_executable_name(argv[0]) for argv in heads if argv}
    if not names or any(_names_git_program(name) for name in names):
        plain = _NULL_REDIRECT.sub("", segment)
        readings = _argv_readings(plain, powershell=False)
        if any(readings) and all(tuple(argv[1:]) in _READS_ONLY for argv in readings):
            return False
        return classify_command(plain).verdict is not CommandVerdict.ALLOWED
    if names <= _ONLY_TEXT:
        return False
    if not names.isdisjoint(_RUNS_ITS_ARGUMENTS):
        return _wrapper_starts_git(words)
    # Any other program: Git's name is an argument unless one of its changing verbs follows it.
    return _changing_verb_follows(words)


def _heads(segment: str) -> list[list[str]]:
    """The segment's words from its program on, in each reading."""
    readings = []
    for argv in _argv_readings(segment.strip().lstrip("@"), powershell=False):
        words = _strip_grouping_prefix(argv)
        while words and _LEADING_ASSIGNMENT.match(words[0]):
            words = words[1:]
        if words:
            readings.append(words)
    return readings


def _verb_of(arguments: list[str]) -> bool:
    """Whether a changing Git verb stands where Git takes one: first, or after an option."""
    for index, word in enumerate(arguments):
        if word.lower() in _WRITES:
            return True
        if not word.startswith("-") and (index == 0 or not arguments[index - 1].startswith("-")):
            return False
    return False


def _read_names(command: str) -> set[str]:
    """The variables that a loop or `read` of the line itself gives a value."""
    names = set(_LOOPED.findall(command))
    for read in _READ_IN.findall(command):
        names.update(re.findall(r"[A-Za-z_]\w*", read))
    return names


def _starts_loop_value(words: list[str]) -> bool:
    """Whether a cmd.exe loop's variable stands where a program does."""
    before = "do"
    in_if = any(word.lower().strip("@(") == "if" for word in words)
    for index, word in enumerate(words):
        if _CMD_LOOP_VALUE.search(word) and (
            before in _BEFORE_A_PROGRAM or (in_if and _verb_of(words[index + 1:]))
        ):
            return True
        before = word.lower().strip("@(") or before
    return False


def _is_operand(word: str, program: str, given: list[str]) -> bool:
    """Whether *word* is a file or a number for *program*, or a script by its own name, so that a
    loop's value in it names no program. *given* is what *program* has before it."""
    shown = _EXPANSION.sub("$", word)  # the slash in `${PWD##*/}` is no path
    own_name = _executable_name(shown)
    if re.search(r"[\\/]", shown) and not (
        _COMPUTED.search(own_name) or _names_git_program(own_name)
    ):
        return True  # `$d/run_tests.sh`
    if program in _POWERSHELLS:
        return bool(given) and given[-1].lower() in ("-f", "-file")
    if program in _SHELLS:
        return not any(_COMMAND_TEXT.match(part) for part in given)
    if program == "timeout":
        return all(part.startswith("-") for part in given)
    return program in _TAKES_FILES


def _filled_in_by_shell(word: str) -> bool:
    """Whether the shell works out the program's own name in *word*, from something other than one
    whole variable of the environment."""
    word = word.strip("()\"'")  # `if ($?) { npm test }`
    if _NO_PROGRAM.fullmatch(word):
        return False
    default = _WITH_DEFAULT.fullmatch(word)
    if default and not _names_git_program(default[2]):
        return default[1].lower() in _SET_BY_SHELL
    whole = _WHOLE_VARIABLE.fullmatch(word)
    if whole:
        return (whole[1] or whole[2]).lower() in _SET_BY_SHELL
    name = re.split(r"[\\/]", _EXPANSION.sub(_FILLED, word))[-1]
    return _FILLED in name or "${" in name or _PATTERN.search(name) is not None


def _program_is_filled_in(word: str, depth: int) -> bool:
    """The same for a word that may be a program, or the command text of `bash -c`."""
    if _BEFORE_WRAPPED.match(word):
        return False
    if re.search(r"\s", word):
        return depth < _MAX_NESTED and _may_work_out_git(word, depth + 1)
    return _filled_in_by_shell(word)


def _is_plain_text(line: str, before: str, start: re.Match[str]) -> bool:
    """Whether what follows *start*, a `<<EOF` in *line*, is text that no shell runs."""
    ahead = line[:start.start()]
    if "((" in ahead or "#" in ahead or re.search("[\"']", _QUOTED.sub("", f"{before}\n{ahead}")):
        return False  # a shift, a comment, or inside a quoted text
    if re.search(r"(?:^|[;&|(])\s*\$", line):  # `$SHELL <<EOF`
        return False
    return _RUNS_ITS_INPUT.isdisjoint(map(_executable_name, _SPLIT.split(line)))


def _without_heredocs(command: str) -> str:
    """*command* without the text given to a program that is no shell: `cat > a.md <<'EOF'`."""
    lines, kept, at = command.split("\n"), [], 0
    while at < len(lines) and "<<" in command:
        line, at = lines[at], at + 1
        starts = list(_HEREDOC.finditer(line))
        kept.append(line)
        if len(starts) != 1 or not _is_plain_text(line, "\n".join(kept[:-1]), starts[0]):
            continue
        tabs, quote, word = starts[0].groups()
        end = next((index for index in range(at, len(lines))
                    if (lines[index].lstrip("\t") if tabs else lines[index]) == word), None)
        # Without quotes around the word the shell still runs the substitutions in the text.
        if end is not None and (quote or not re.search(r"\$\(|`", "\n".join(lines[at:end]))):
            at = end + 1
    return "\n".join(kept) if kept else command


def _given_values(command: str) -> set[str]:
    """The variables that the line itself sets to what may be, or be part of, Git's name."""
    return {found[1] for found in _ASSIGNED.finditer(command)
            if found[0].endswith("+=") or not _NUMBER_OR_RUNNER.match(command, found.end())}


def _may_work_out_git(command: str, depth: int = 0) -> bool:
    """Whether a program named by a variable, a substitution or a pattern may be a changing Git."""
    if os.name != "nt":  # cmd.exe has neither
        command = _without_heredocs(command)
        for pattern, value in _HARMLESS:
            command = pattern.sub(value, command)
    assigned = _given_values(command)
    read = assigned | _read_names(command)
    bare = _FUNCTION.sub("", command)
    positional = bare != command or _SETS.search(command) is not None
    cmd_loop = _CMD_LOOP.search(command) is not None
    for segment in split_compound_command(bare):
        for words in _heads(segment):
            if cmd_loop and _starts_loop_value(words):
                return True
            wraps = _executable_name(words[0]) in _RUNS_ITS_ARGUMENTS
            starts = True  # whether a program can still stand here
            program, since = "", 0  # the last one named, and where its arguments begin
            for index, word in enumerate(words if wraps else words[:1]):
                operand = _is_operand(word, program, words[since:index])
                given = read if starts and not operand else assigned
                runs = _executable_name(word) in _RUNS_ITS_ARGUMENTS
                is_program = starts and not operand and not runs
                starts = starts and (
                    runs or operand or _BEFORE_WRAPPED.match(word) is not None)
                if starts and runs:
                    program, since = _executable_name(word), index + 1
                if not _COMPUTED.search(word):
                    continue
                if is_program and _program_is_filled_in(word, depth):
                    return True
                if (
                    "$(" in word or "`" in word
                    or not given.isdisjoint(re.findall(r"\w+", word))
                    or (positional and _POSITIONAL.search(word))
                    or _verb_of(words[index + 1:])
                ):
                    return True
    return False


def _backgrounds(script: str) -> bool:
    """Whether a Unix shell would leave a part of *script* running: `npm start &` (JB-651)."""
    # A quote that never ends stays as it is, and is looked at once.
    unquoted = _QUOTED.sub(lambda found: found[0] if found[1] in ("", "\\") else "", script)
    return _IN_BACKGROUND.search(_NO_OPERATORS.sub("", unquoted)) is not None


def _next_is_value(wrapper: str, option: str) -> bool | None:
    """Whether the word after *option* is its value; None when that is not known."""
    letters = _TAKES_A_WORD.get(wrapper)
    if not option.startswith("-") or option in ("-", "--"):
        return False
    if letters is None or option.startswith("--"):
        return False if "=" in option else None
    takes = next((at for at, letter in enumerate(option) if at and letter in letters), 0)
    return takes == len(option) - 1  # `-n5` has its value already


def _started(words: list[str]) -> list[int]:
    """Where a program stands in *words*: first, and after each wrapper. Where the word after a
    wrapper's option may be that option's value or the program, it counts and so does the next."""
    found, at = [0], 0
    while at < len(words) and len(found) <= _MAX_WRAPPERS:
        wrapper = _executable_name(words[at])
        if wrapper not in _WRAPS:
            break
        if wrapper == "command" and words[at + 1:at + 2] in (["-v"], ["-V"]):
            break  # only says where the program is
        at += 1
        lock_file = wrapper == "flock"  # it names one before the program
        while at < len(words) and len(found) <= _MAX_WRAPPERS:
            if _BEFORE_WRAPPED.match(words[at]) or (wrapper == "cmd" and words[at][:1] == "/"):
                at += 1
                continue
            value = _next_is_value(wrapper, words[at - 1])
            if not value:
                found.append(at)
            if value is False and not lock_file:
                break
            lock_file = lock_file and value is not False
            at += 1
    return found


def _in_background(sudo_arguments: list[str]) -> bool:
    """Whether sudo is told to leave its program running: `sudo -b`, `sudo -nb`."""
    after = ""
    for argument in sudo_arguments:
        if after and _next_is_value("sudo", after):
            after = ""
            continue
        if not argument.startswith("-") or argument == "--":
            return False
        letters = re.split(f"[{_TAKES_A_WORD['sudo']}]", argument[1:])[0]
        if argument == "--background" or (argument[1:2] != "-" and "b" in letters):
            return True
        after = argument
    return False


def _program_outlives(name: str, arguments: list[str], depth: int) -> bool:
    if name in _OUTLIVING_FIRST or name in _OUTLIVING:
        return True
    given = {argument.lower() for argument in arguments}
    if name == "crontab":
        return "-l" not in given
    if not given.isdisjoint(_SERVICE_WORDS.get(name, ())):
        return True
    if name == "sudo":
        return _in_background(arguments)
    if name not in _SHELLS and name not in ("cmd", "flock"):  # `flock x -c "..."`
        return False
    texts = [_strip_surrounding_quotes(word) for word in arguments]
    return any(
        (name != "cmd" and _backgrounds(text))
        or (depth < _MAX_NESTED and re.search(r"\s", text) and outlives_command(text, depth + 1))
        for text in texts
    )


@lru_cache(maxsize=256)  # each shell named in a line asks about the same texts after it
def outlives_command(command: str, depth: int = 0) -> bool:
    """Whether *command* starts a program that goes on when it ends."""
    if os.name != "nt" and _backgrounds(command):  # for cmd.exe a lone `&` only joins two commands
        return True
    if _AUTOSTART.search(command) and _writes_autostart(command):
        return True
    for runs, starts in _STARTERS:
        head = runs.search(command)
        if head and starts.search(command, head.end()):
            return True
    for segment in split_compound_command(command):
        for words in _heads(segment):
            started = _started(words)
            if len(started) > _MAX_WRAPPERS or any(
                _program_outlives(_executable_name(words[at]), words[at + 1:], depth)
                for at in started
            ):
                return True
            if _executable_name(words[0]) in _RUNS_ITS_ARGUMENTS and any(
                _executable_name(word) in _OUTLIVING for word in words[1:]
            ):
                return True
    return False


def _join_quoted(command: str, words: re.Pattern[str]) -> str:
    """*command* with each word that is quoted in part written the way the shell reads it."""
    def plain(found: re.Match[str]) -> str:
        word = found[0]
        if _WHOLLY_QUOTED.fullmatch(word) or not re.search("[\"']", word):
            return word
        value = re.sub(r"\"([^\"]*)\"" if words is _JOINED_WORDS[0] else r"\"([^\"]*)\"|'([^']*)'",
                       lambda part: next((text for text in part.groups() if text), ""), word)
        return f'"{value}"' if re.search(r"[\s&|;<>()]", value) else value

    return words.sub(plain, command)


def changes_git(command: str) -> bool:
    """Whether *command* may change Git's state. Doubt about a Git part counts as changing."""
    readings = [command, *(_join_quoted(command, words) for words in _JOINED_WORDS)]
    readings.append(_QUOTE_IN_WORD.sub("", command))  # `bash -c "g'i't stash"`
    if os.name != "nt":
        readings.append(re.sub(r"\\(\w)", r"\1", command))  # `g\it` is git there
    return any(_may_change_git(reading) for reading in dict.fromkeys(readings))


def _may_change_git(command: str) -> bool:
    if _OTHER_CHANGES.search(command):
        return True
    text = shell_text(command.strip(), powershell=False)
    read = command if text is None else text
    if _may_work_out_git(read):
        return True
    words = _SPLIT.split(read)
    if not any(_names_git_program(word) for word in words):
        return False
    if text is None or any(pattern.search(text) for pattern in (
        _PIPE_TO_SHELL_RE, _ENCODED_EXEC_RE, _SHELL_EXEC_RE, _POSIX_COMMAND_SUBSTITUTION_RE,
    )):
        return True
    return any(_segment_changes_git(segment) for segment in split_compound_command(text))


def _git_refusal(command: str) -> str:
    if not changes_git(command):
        return ""
    if _OTHER_CHANGES.search(command) or any(map(_names_git_program, _SPLIT.split(command))):
        return GIT_CHANGES
    return PLAIN_NAMES


def helper_command_refusal(tool_id: str, arguments: dict[str, Any], *, allowed: bool) -> str:
    """Why a writing helper may not make this call, or ''. ``allowed``: Electron opened commands."""
    if tool_id not in _PROGRAM_TOOLS:
        return ""
    if not allowed:
        return NO_COMMANDS
    if tool_id != "run_command" or arguments.get("run_in_background"):
        return ONLY_FOREGROUND
    command = arguments.get("command")
    if not isinstance(command, str):
        return ""
    if outlives_command(command):
        return ONLY_FOREGROUND
    return _git_refusal(command)


__all__ = ["changes_git", "helper_command_refusal", "outlives_command"]
