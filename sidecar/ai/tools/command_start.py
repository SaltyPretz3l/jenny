"""Row 252: what an "Ask before" or "Never allow" command rule from Settings covers.

The command and anything typed after it, in every part of a joined command (owner pick D2 A,
2026-12-23). The other direction from ``command_prefix.py``: that module decides what may run
without a card, so doubt matches nothing; here doubt is ``"unclear"``, and the caller asks first.
So the command named anywhere among a part's words is doubt too: many programs (``if exist x``,
``find -exec``, ``sudo``) run the words after them, and no list of those is complete.
A quoted word or a setting's value that holds a command line of its own (``trap 'rm x' EXIT``,
``GIT_SSH_COMMAND='rm x' git fetch``) is doubt as well. Case never matters, for the same reason.
A script file that runs the command itself is not covered, and Settings says so; Python or
JavaScript the model wrote asks when it starts programs.

Mirrors ``services/tools/command-start.js`` exactly; both are driven by
``tests/fixtures/command-start-cases.json``. Dependency-free so the policy matcher can import it.
"""

from __future__ import annotations

import re
import unicodedata
from functools import lru_cache
from itertools import takewhile
from typing import Any, NamedTuple

MAX_RULE_CHARS = 1024
MAX_COMMAND_CHARS = 32_768
# More than anyone reads in one card: such a line asks.
_MAX_PARTS = 256
_MAX_WORDS = 2048
# The tools that run a command line the model wrote, and the scripts of one that are command lines.
COMMAND_TOOLS = frozenset(
    {"run_command", "monitor", "terminal_run", "run_temp_script", "python_execute"}
)
_OTHER_SCRIPT_LANGUAGES = frozenset({"python", "javascript"})
# The usual ways such code starts a program. Code that hides one is not found: these rules are not
# a sandbox.
_STARTS_PROGRAMS_RE = re.compile(
    r"\b(?:subprocess|popen\w*|pty|ctypes|child_process|execa|startfile|posix_spawnp?|__import__"
    r"|importlib)\b|\bos\s*\.\s*(?:system|exec|spawn)"
    r"|\bfrom\s+os\s+import\b(?!\s+(?:path|environ|getcwd|listdir|walk)\s*$)"
    r"|\bgetattr\s*\(\s*os\b|\bcreate_subprocess_"
    r"|\b(?:pexpect|wexpect|plumbum|win32api|win32process|ShellExecute\w*|WScript)\b"
    r"|(?:^|[;:])[^\S\r\n]*(?:import\s+(?:[\w.]+(?:\s+as\s+\w+)?\s*,\s*)*|from\s+)"
    r"(?:git|sh|invoke|fabric)\b"
    r"|\b(?:Deno|Bun)\s*\.\s*(?:Command|run|spawn|\$)"
    r"|['\"](?:simple-git|shelljs|zx|cross-spawn|node-pty)['\"]",
    re.IGNORECASE | re.MULTILINE | re.ASCII,
)
_LINE_ENDS_RE = re.compile("\r\n?|[\u2028\u2029]")
_ODD_BLANKS_RE = re.compile("[\u1680\ufeff]")
# A rule of Jenny's own, never one the user typed: a share of another PC named anywhere, as where a
# redirect or an archive goes (`> \\host\share\x`, JB-666). In code each backslash may be written
# twice. Not `https://host/x`. The shell may fill in the host (`\\%H%\s`), and `file://host/share`
# names one too (JB-692).
_TO_A_SHARE = "\\\\"
_SHARE_RE = re.compile(
    r"(?:(?<![\w.:/\\])[/\\]{2,4}|(?<=[\w-]{2}:)\\{2,4}"
    r"|(?<=\b[Ff][Ii][Ll][Ee]:)/{2}(?:/{2,3})?(?!localhost/))"
    r"(?:\?[/\\]+UNC|(?:[\w.$@-]|%\w{1,80}%|!\w{1,80}!|\$env:|\$\{[^\s{}]{1,80}\}"
    r"|\$\([^\s()]{1,80}\))+)[/\\]+[\w$%!]",
    re.ASCII,
)
# Another rule of Jenny's own: a build tool's publishing task, wherever it stands among the others
# (`gradle build :lib:publish`, `mvn install deploy`, JB-694). Publishing to this PC's own Maven
# folder sends nothing.
_A_BUILD_THAT_PUBLISHES = "\\publish"
_PUBLISHES_RE = re.compile(
    r"(?<![\w-])(?:gradlew?|mvn[wd]?|sbt)(?:\.(?:bat|cmd|exe))?[\"']?\s[^&|;\n]{0,400}?"
    r"(?<![\w./\\=-])(?:[\w-]{0,60}:){0,8}"
    r"(?:publish(?!\w{0,80}ToMavenLocal\b)\w*|uploadArchives|deploy|jib)(?![\w./\\-])",
    re.ASCII | re.IGNORECASE,
)
# What a commit is to be called runs nothing, unless the shell fills something in.
_COMMITS_RE = re.compile(r"\bgit\b[^&|;\n\"']{0,200}?\bcommit\b", re.ASCII)
_MESSAGE_RE = re.compile(
    r"(\s-[a-z]{0,8}m|\s--message)(?:=|\s{0,9})(?:\"[^\"$`]*\"|'[^']*')", re.ASCII)
_OWN_RULES = {_TO_A_SHARE: _SHARE_RE, _A_BUILD_THAT_PUBLISHES: _PUBLISHES_RE}
_PART_ENDS = frozenset("&|;\n\r(){}")
# cmd.exe also splits at a vertical tab and a form feed, PowerShell at every Unicode space.
_BLANKS = frozenset(
    " \t\v\f\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000"
)
_BLANK = "[" + "".join(sorted(_BLANKS)) + "]"
_COMPUTED_CALL_RE = re.compile("&" + _BLANK + r"*\(")
# PowerShell takes a typographic dash for a hyphen, in a command's name too.
_DASHES_RE = re.compile("[\u2013-\u2015]")
# Something the shell fills in, so the word cannot be read: a variable, a wildcard, an escape, a
# redirect. PowerShell also reads curly quotes as quotes.
_OPAQUE = frozenset("$%^`*?[]<>!\u2018\u2019\u201a\u201b\u201c\u201d\u201e")
_STREAM_JOIN_RE = re.compile(r"[0-9]?>&[0-9]")
_ASSIGNMENT_RE = re.compile(r"\$?[A-Za-z_][A-Za-z0-9_]*=|\$[A-Za-z_][A-Za-z0-9_:]*=")
_POWERSHELL_VARIABLE_RE = re.compile(r"\$[A-Za-z_][A-Za-z0-9_:]*")
_EXECUTABLE_SUFFIX_RE = re.compile(r"\.(?:exe|cmd|bat|com|ps1)\Z")
_KEYWORDS = frozenset({"!", "if", "then", "else", "elif", "do", "while", "until", "time"})
# They run the rest of the line, or their input, as another command.
_LAUNCHERS = frozenset(
    {
        ".", "builtin", "busybox", "call", "chroot", "command", "conhost", "doas", "env", "eval",
        "exec", "flock", "forfiles", "icm", "iex", "invoke-expression", "invoke-command", "ionice",
        "mshta", "nice", "nohup", "parallel", "pcalua", "psexec", "runas", "rundll32", "saps",
        "schtasks", "script", "setsid", "source", "ssh", "start", "start-job", "start-process",
        "stdbuf", "su", "sudo", "systemd-run", "taskset", "timeout", "trap", "watch", "wmic", "wsl",
        "xargs",
    }
)
# They give a program another name, which a later command may use.
_NAMERS = frozenset({"alias", "doskey", "new-alias", "nal", "sal", "set-alias"})
# Given its code on the command line, as `python -c "..."` is.
_CODE_RUNNER_RE = re.compile(r"(?:python|pythonw|py|node|nodejs|deno|bun)[0-9.]*")
_OTHER_CODE_RUNNERS = frozenset({"perl", "php", "ruby"})
# The option of a shell whose next word is a command line, where the shell is not the program.
_RUNS_TEXT_RE = re.compile(r"[-+][a-z]*c|-co[a-z]*|-e[a-z]*|/[ck].*")
# Their value is a message: `git commit -m "fix; then push"`.
_MESSAGE_OPTION_RE = re.compile(
    r"-[a-z]*m|--(?:message|body|title|notes|subject|description)", re.IGNORECASE | re.ASCII
)
_SHELLS = frozenset(
    {"bash", "cmd", "csh", "dash", "fish", "ksh", "powershell", "pwsh", "sh", "tcsh", "zsh"}
)
# Between the words of a command line inside one word, and what may stand around each.
_INNER_SPLIT_RE = re.compile("(?:" + _BLANK + r"|[&|;\n\r(){}])+")
_INNER_EDGE_RE = re.compile(r"^[!@\"']+|(?<![\"'])[\"']+\Z")
_PIECE_ENDS_RE = re.compile(r"[,;=]")
_SWITCH_RE = re.compile(r"/[a-z]")
_OPTION_RE = re.compile(r"--?[^-]")
_LETTERS_RE = re.compile(r"-[a-z0-9]*|/[a-z]")
_FILLED_IN_RE = re.compile("[$%^`*?\\[\\]<>!{&\u2018-\u201e]")
_OPTION_FIRSTS = frozenset({"-", "/", "+"})
# A shorter option is a bundle of letters (`-rf`), not a word that may be cut short.
_MIN_CUT_CHARS = 4
# How far a `{` is followed to its `}`; a longer one is not read.
_MAX_BRACE_CHARS = 256
_VALUE_ENDS_RE = re.compile(r"[&|;\n\r(){}]+")
_UNSTORABLE_RE = re.compile(r"[\s\"'\x00-\x1f\x7f-\x9f]")


@lru_cache(maxsize=1)  # every rule asks about the same call
def _starts_programs(code: str) -> bool:
    """Whether code starts a program, read in a plain form both runtimes agree on (JB-576).

    They do not agree on which line ends ``^`` stands after, and Python reads ``\u017f`` in a name
    as ``s``.
    """
    plain = _LINE_ENDS_RE.sub("\n", unicodedata.normalize("NFKC", code))
    plain = _ODD_BLANKS_RE.sub(" ", plain)
    # Python reads on after a backslash at a line's end, but not in a comment, so both forms count
    # (JB-613).
    joined = plain.replace("\\\n", " ")
    return any(_STARTS_PROGRAMS_RE.search(form) for form in (plain, joined))


class _Word(NamedTuple):
    text: str
    opaque: bool


def _brace_list_end(text: str, start: int) -> int | None:
    """The index of the ``}`` that ends a list Bash writes out before it runs anything.

    ``git {push,origin}`` runs as ``git push origin``. -1 where the brace is only a brace, None
    when it goes on too long to tell.
    """
    depth, quote, listed = 0, "", False
    for index in range(start, len(text)):
        if index - start > _MAX_BRACE_CHARS:
            return None
        character = text[index]
        if quote:
            quote = "" if character == quote else quote
        elif character in "\"'":
            quote = character
        elif character == "{":
            depth += 1
        elif character == "}":
            depth -= 1
            if not depth:
                return index if listed else -1
        elif character in _PART_ENDS or character in _BLANKS:
            return -1
        else:
            listed = listed or character == "," or text.startswith("..", index)
    return -1


class _Splitter:
    """Splits a command line into parts of words; ``split`` is None when it cannot do so safely."""

    def __init__(self, *, lines: bool = False) -> None:
        # After a comment or here-document mark a quote may be plain text. ``lines``: a script
        # file, where cmd.exe ends a quote at the end of its line.
        self.loose = lines
        self.parts: list[list[_Word]] = []
        self.words: list[_Word] = []
        self.text: str | None = None
        self.opaque = False
        self.list_end = -1

    def add(self, character: str, *, opaque: bool) -> None:
        self.text = (self.text or "") + character
        self.opaque = self.opaque or opaque

    def end_word(self) -> None:
        if self.text is not None:
            self.words.append(_Word(self.text, self.opaque))
        self.text, self.opaque = None, False

    def end_part(self) -> None:
        self.end_word()
        if self.words:
            self.parts.append(self.words)
        self.words = []

    def quoted(self, quote: str, character: str, following: str) -> bool:
        """Take one character inside quotes; False when the line cannot be read."""
        if quote == '"':
            # Runs another command inside the quotes, or a quote that some shells end here and
            # some do not.
            if (
                character == "`" or (character, following) in {("$", "("), ("\\", '"')}
                or (self.loose and character in "\r\n")
            ):
                return False
            self.add(character, opaque=character in "$%")
            return True
        # cmd.exe does not know single quotes: there, this would end the part, or begin or end a
        # quote, which moves every later one (JB-474).
        if character in _PART_ENDS or character == '"':
            return False
        self.add(character, opaque=character == "%")
        return True

    def in_list(self, text: str, index: int) -> bool | None:
        """Whether this character belongs to a brace list; None when that cannot be told."""
        if index > self.list_end and text[index] == "{":
            end = _brace_list_end(text, index)
            if end is None:
                return None
            self.list_end = max(self.list_end, end)
        return index <= self.list_end

    def bare(self, text: str, index: int, following: str) -> bool:
        """Take one character outside quotes; False when the line cannot be read."""
        character = text[index]
        if character == "`" or (character in "$<>" and following == "("):
            return False
        # An escaped quote, or a command that goes on in the next line.
        if character in "\\^" and following and following in "\"'\r\n":
            return False
        # A PowerShell here-string.
        if self.text is None and character == "@" and following and following in "\"'":
            return False
        in_list = self.in_list(text, index)
        if in_list is None:
            return False
        if in_list:
            self.add(character, opaque=True)
        elif character in _PART_ENDS:
            self.end_part()
        elif character in _BLANKS:
            self.end_word()
        else:
            self.loose = (
                self.loose or (character == "#" and self.text is None)
                or (character == "<" and following == "<")
            )
            self.add(character, opaque=character in _OPAQUE)
        return True

    def split(self, command: str) -> list[list[_Word]] | None:
        # A stream joined to another (`2>&1`) is not a second command.
        text = _DASHES_RE.sub("-", _STREAM_JOIN_RE.sub(" ", command))
        quote = ""
        for index, character in enumerate(text):
            following = text[index + 1 : index + 2]
            if quote and character == quote:
                quote = ""
            elif quote:
                if not self.quoted(quote, character, following):
                    return None
            elif character in "\"'":
                quote = character
                self.text = self.text or ""
            elif not self.bare(text, index, following):
                return None
            elif character == "&" and text[index - 1 : index] != "&" and _COMPUTED_CALL_RE.match(
                text, index
            ):
                # PowerShell runs what `& (...)` works out to, whatever its pieces spell.
                self.parts.append([_Word("&(", opaque=True)])
        if quote:
            return None
        self.end_part()
        return self.parts


def _from_program(words: list[_Word]) -> list[_Word]:
    """The words from the program on: assignments and shell keywords before it are skipped."""
    start = 0
    while start < len(words):
        text = words[start].text
        if text.lower() in _KEYWORDS or _ASSIGNMENT_RE.match(text):
            start += 1
        elif (
            _POWERSHELL_VARIABLE_RE.fullmatch(text)
            and start + 1 < len(words) and words[start + 1].text == "="
        ):
            start += 2
        else:
            break
    return words[start:]


def _program_names(text: str) -> tuple[str, ...]:
    """A program may be written with its folder; in a POSIX shell a backslash is dropped instead.

    cmd.exe takes a leading ``@``, and an option right after a command of its own (``del/q``).
    The last name is both at once, ``/bin/r\\m`` (JB-427). Keep the first one first.
    """
    lower = text.lower().lstrip("@")
    plain = lower.replace("\\", "")
    names = (
        re.split(r"[\\/]", lower)[-1], plain, re.split(r"[/,;=]", lower)[0],
        plain.rsplit("/", 1)[-1],
    )
    return tuple(_EXECUTABLE_SUFFIX_RE.sub("", name) for name in names)


def _last_piece(text: str) -> str:
    """cmd.exe ends a word at these as well: in ``if exist x,git push`` a program starts inside."""
    pieces = _PIECE_ENDS_RE.split(text)
    return _program_names(pieces[-1])[0] if len(pieces) > 1 else ""


class _Read(NamedTuple):
    """A word with the names it has as a program."""

    opaque: bool
    first: str
    plain: str
    names: tuple[str, ...] = ()
    several: bool = False
    value: tuple[str, ...] = ()
    tail: str = ""
    glued: str = ""
    lead: str = ""


class _Inner(NamedTuple):
    """The start of a command line written inside one word, with its program's names."""

    names: tuple[str, ...]
    words: tuple[str, ...]


class _Part(NamedTuple):
    words: list[_Read]
    inner: list[_Inner]
    code: bool


def _inner_line(text: str) -> _Inner:
    words = [
        word for piece in _INNER_SPLIT_RE.split(text) if (word := _INNER_EDGE_RE.sub("", piece))
    ]
    return _Inner(
        _program_names(words[0] if words else ""),
        tuple(word.lower().replace("\\", "") for word in words),
    )


def _value_of(text: str) -> str:
    """What follows the first ``=`` of a word: a variable's or an option's value."""
    return text.partition("=")[2]


def _inner_lines(words: list[_Word]) -> list[_Inner]:
    """The command lines the words of a part may hold.

    Each part of a value and of a quoted word. A message is read from its start only.
    """
    lines: list[str] = []
    for at, word in enumerate(words):
        lines.extend(_VALUE_ENDS_RE.split(_value_of(word.text)))
        if not _INNER_SPLIT_RE.search(word.text):
            continue
        if at and _MESSAGE_OPTION_RE.fullmatch(words[at - 1].text):
            lines.append(word.text)
        else:
            lines.extend(_VALUE_ENDS_RE.split(word.text))
    return [_inner_line(line) for line in lines if line.strip()]


def _runs_code(words: list[_Read]) -> bool:
    """Code on the command line that starts a program, or in a language not looked into."""
    given = [word.plain for word in words if word.several]
    names = [name for word in words for name in word.names]
    if not given or not names:
        return False
    if not _OTHER_CODE_RUNNERS.isdisjoint(names):
        return True
    return any(map(_CODE_RUNNER_RE.fullmatch, names)) and any(map(_starts_programs, given))


def _glued_options(text: str) -> str:
    """The options typed straight after the program (``rd/s``)."""
    at = text.find("/")
    return text[at:].lower() if at > 0 and "\\" not in text and ":" not in text else ""


def _lead_of(word: _Word) -> str:
    """What is written of a word before the shell fills something in."""
    if not word.opaque:
        return ""
    return _FILLED_IN_RE.split(word.text, maxsplit=1)[0].lower().replace("\\", "")


def _read_part(words: list[_Word]) -> _Part:
    read = [
        _Read(
            word.opaque, word.text[:1], word.text.lower().replace("\\", ""),
            _program_names(word.text), _INNER_SPLIT_RE.search(word.text) is not None,
            _inner_line(_value_of(word.text)).words, _last_piece(word.text),
            _glued_options(word.text), _lead_of(word),
        )
        for word in _from_program(words)
    ]
    return _Part(read, _inner_lines(words), _runs_code(read))


@lru_cache(maxsize=1)  # every rule of a project asks about the same command
def _read_command(command: str, lines: bool) -> list[_Part] | None:
    parts = _Splitter(lines=lines).split(command)
    if parts is None or len(parts) > _MAX_PARTS or sum(map(len, parts)) > _MAX_WORDS:
        return None
    return [_read_part(words) for words in parts]


def _may_be(word: _Read, wanted: str) -> bool:
    """Whether a word the shell fills in may turn out to be ``wanted``: what is written must fit.

    ``40%`` in a message and ``--format=%h`` cannot be ``--force``; ``$X``, ``pu*`` and ``-r$X``
    may be.
    """
    if not word.opaque:
        return False
    lead = word.lead
    return wanted.startswith(lead) or bool(
        _LETTERS_RE.fullmatch(lead) and lead[0] == wanted[0] and not wanted.startswith("--")
    )


def _holds(words: list[_Read], wanted: str) -> bool:
    """Whether ``words`` hold one word of the rule, wherever and however it is written.

    ``-fr`` and ``--recursive --force`` for ``-rf``, ``/q/s`` for ``/s``.
    """
    if any(
        _may_be(word, wanted) or word.plain == wanted or wanted in word.value for word in words
    ):
        return True
    if _SWITCH_RE.fullmatch(wanted):
        return any(word.first == "/" and wanted[1] in word.plain.split("/") for word in words)
    if not _OPTION_RE.match(wanted):
        return False
    options = [word.plain for word in words if word.first == "-"]
    # An option may be cut short (`--forc`, `-Rec`) or carry its value.
    if any(
        option.startswith(wanted + "=")
        or (
            len(wanted) >= _MIN_CUT_CHARS and _OPTION_RE.match(option)
            and wanted.startswith(option)
        )
        for option in options
    ):
        return True
    return not wanted.startswith("--") and all(
        any(option[2:3] == letter if option.startswith("--") else letter in option
            for option in options)
        for letter in wanted[1:]
    )


def _rest_matches(words: list[_Read], at: int, rest: list[str]) -> str:
    """The words after the one at ``at`` against the rule's words after its program."""
    after = words[at + 1 :]
    index = 0
    while (
        index < len(rest) and index < len(after) and not after[index].opaque
        and after[index].plain == rest[index]
    ):
        index += 1
    if index == len(rest):
        return "match"
    glued = words[at].glued
    left = [_Read(False, "/", glued), *after[index:]] if glued else after[index:]
    if not left:
        return "no"
    if _may_be(left[0], rest[index]):
        return "unclear"
    # `git -C folder push`: an option before the rest of the rule may hide it, and an option of
    # the rule may stand anywhere.
    options = left[0].first in _OPTION_FIRSTS or rest[index][:1] in _OPTION_FIRSTS
    hidden = options and all(_holds(left, wanted) for wanted in rest[index:])
    return "unclear" if hidden else "no"


def _is_shell(names: tuple[str, ...]) -> bool:
    return not _SHELLS.isdisjoint(names)


def _given_text(word: _Read) -> bool:
    """A shell given an option, or text in place of a script file's name, runs that text."""
    return word.opaque or word.several or word.first in _OPTION_FIRSTS


def _given_text_later(words: list[_Read]) -> bool:
    """The same for the words after a shell named further along, where the word is more often a
    folder or a search (``go test ./cmd -v``)."""
    if words[0].first not in _OPTION_FIRSTS:
        return words[0].several or "$" in words[0].plain or "%" in words[0].plain
    options = takewhile(lambda word: word.first in _OPTION_FIRSTS, words)
    return any(_RUNS_TEXT_RE.fullmatch(word.plain) for word in options)


def _inner_names(line: _Inner, program: str, rest: list[str]) -> bool:
    if _is_shell(line.names) and line.words[1:] and line.words[1][:1] in {"-", "/", "+", "<"}:
        return True
    if program not in line.names:
        return False
    return _rest_matches([_Read(False, word[:1], word) for word in line.words], 0, rest) != "no"


def _renames(words: list[_Read], program: str, rest: list[str]) -> bool:
    """``git config alias.p push`` and ``Set-Alias g git``.

    A later command would run the program under another name. Reading an alias, or one for
    another git command, is not that.
    """
    if not _NAMERS.isdisjoint(words[0].names):
        return any(program in word.names or word.tail == program for word in words)
    alias = next((at for at, word in enumerate(words) if word.plain.startswith("alias.")), None)
    if (
        alias is None or not any("git" in word.names for word in words)
        or not any(word.plain == "config" for word in words)
    ):
        return False
    return any(
        word.opaque or word.first == "!" or (program == "git" and (
            not rest or not set(_INNER_SPLIT_RE.split(word.plain)).isdisjoint(rest)
        ))
        for word in words[alias + 1 :]
    )


def _part_matches(part: _Part, rule_words: list[str]) -> str:
    words, program, rest = part.words, rule_words[0], rule_words[1:]
    held = part.code or any(_inner_names(line, program, rest) for line in part.inner)
    if not words:
        return "unclear" if held else "no"
    if words[0].opaque:
        return "unclear"
    names = words[0].names
    if program in names:
        answer = _rest_matches(words, 0, rest)
        if answer != "no":
            return answer
    named_later = any(
        not word.opaque and (program in word.names or word.tail == program)
        and _rest_matches(words, at, rest) != "no"
        for at, word in enumerate(words) if at
    )
    if named_later or not _LAUNCHERS.isdisjoint(names) or _renames(words, program, rest):
        return "unclear"
    # A shell given a script file runs a script; with nothing it runs what it reads. Anywhere, as
    # `find -exec sh -c` does.
    runs_text = (_is_shell(names) and (len(words) == 1 or _given_text(words[1]))) or any(
        not word.opaque and _is_shell(word.names) and _given_text_later(words[at + 1 :])
        for at, word in enumerate(words[:-1]) if at
    )
    return "unclear" if held or runs_text else "no"


def normalize_command_start(typed: object) -> tuple[str, str | None]:
    """``(state, stored form)``; the state is ok, empty, joined, unreadable or too_long."""
    text = typed.strip() if isinstance(typed, str) else ""
    if not text:
        return "empty", None
    if len(text) > MAX_RULE_CHARS:
        return "too_long", None
    parts = _Splitter().split(text)
    if parts and len(parts) > 1:
        return "joined", None
    words = parts[0] if parts else []
    if (
        not words or len(_from_program(words)) != len(words)
        or any(word.opaque or not word.text or _UNSTORABLE_RE.search(word.text) for word in words)
    ):
        return "unreadable", None
    program = _program_names(words[0].text)[0]
    if not program:
        return "unreadable", None
    return "ok", " ".join([program, *(word.text.lower() for word in words[1:])])


def match_command_start(command: object, start: object, *, lines: bool = False) -> str:
    """``"match"``, ``"unclear"`` or ``"no"``."""
    if not isinstance(command, str) or not command.strip():
        return "no"
    own = _OWN_RULES.get(start) if isinstance(start, str) else None
    if own is not None:
        text = _MESSAGE_RE.sub(r"\1 ", command) if _COMMITS_RE.search(command) else command
        return "match" if own.search(text) else "no"
    # A rule that cannot be read is a restriction whose reach is unknown.
    if len(command) > MAX_COMMAND_CHARS or normalize_command_start(start) != ("ok", start):
        return "unclear"
    parts = _read_command(command, lines)
    if parts is None:
        return "unclear"
    program, *rest = str(start).split(" ")
    rule_words = [program, *(word.replace("\\", "") for word in rest)]
    answers = {_part_matches(words, rule_words) for words in parts}
    return "match" if "match" in answers else "unclear" if "unclear" in answers else "no"


def match_command_call(tool_name: str, arguments: dict[str, Any], start: object) -> str:
    """What a rule says about one call of a command tool."""
    script = tool_name == "run_temp_script"
    if tool_name == "python_execute" or (
        script and arguments.get("language") in _OTHER_SCRIPT_LANGUAGES
    ):
        code = arguments.get("script" if script else "code")
        if start == _TO_A_SHARE:
            return match_command_start(code, start)
        return "unclear" if isinstance(code, str) and _starts_programs(code) else "no"
    if script:
        return match_command_start(arguments.get("script"), start, lines=True)
    return match_command_start(arguments.get("command"), start)


__all__ = ["COMMAND_TOOLS", "match_command_call", "match_command_start", "normalize_command_start"]
