"""Arguments that turn an allowlisted read-only tool into a writer or a launcher.

``shell_security`` admits text and listing tools by name. This module looks at what they are
given, as the program receives it (``shell_words``), and returns why the command needs approval.
sed and awk carry a small program of their own: sed's is read command by command, and anything
not known to be harmless asks (JB-475).
"""

from __future__ import annotations

import re

from sidecar.ai.tools.builtins.shell_words import uses_cmd

_FIND_EXECUTION_ARGUMENTS = frozenset({
    "-exec", "-execdir", "-ok", "-okdir", "-delete",
    # these write to a file named on the command line
    "-fprint", "-fprint0", "-fprintf", "-fls",
    # the folders to search come from a file the scope check does not read
    "-files0-from",
})
_RG_LAUNCH_ARGUMENTS = frozenset({"--pre", "--hostname-bin"})
# awk programs that shell out, read extra input, write files, load code from a file the
# classifier cannot inspect (`@include`, `@load`), call a function by a computed name, or
# change which files are read.
_AWK_UNSAFE_RE = re.compile(
    r"system[\s\\]*\(|getline|[|>]|@include|@load|@\s*[A-Za-z_]\w*\s*\(|\bARG[VC]\b"
)
# awk options that take the program or a library from a file: `-f`/`--file`,
# gawk `-i`/`--include`, `-l`/`--load`, `-E`/`--exec`. `-F` (field separator)
# is case-distinct and stays allowed.
_AWK_FILE_OPTION_RE = re.compile(r"^(?:-[A-Za-z]*[filE]|--(?:file|include|load|exec)(?:=|$))")
_AWK_VALUE_OPTIONS = ("-F", "-v")
_SED_FLAG_LETTERS = frozenset("nErsuzb")
_SED_LONG_FLAGS = frozenset({
    "--quiet", "--silent", "--regexp-extended", "--separate", "--unbuffered", "--null-data",
    "--zero-terminated", "--posix", "--debug", "--sandbox", "--version", "--help", "--binary",
})
_SED_IN_PLACE = "sed in-place edit rewrites the file"
_SED_SCRIPT_FILE = "sed script file is not inspectable"
_SED_UNSAFE = "sed command can execute or write a file"
_SED_UNKNOWN_OPTION = "sed option is not known to be read-only"
_SED_ADDRESS_NUMBER_RE = re.compile(r"[0-9]+(?:~[0-9]+)?|\$|[+~][0-9]+")
_SED_LABEL_RE = re.compile(r"[ \t]*[^\s;}]*")
_SED_COMMAND_END_RE = re.compile(r"[ \t]*(?=[;\n}#]|\Z)")
_SED_SUBSTITUTE_FLAGS_RE = re.compile(r"[gpIiMm0-9]*")
# A variable cmd.exe edits before use: `%OS:~0,0%`, `%OS:a=b%`.
_CMD_EDITED_VARIABLE_RE = re.compile(r"%[^%\s:]+:(?:~|[^%=]*=)[^%]*%")
_CMD_VARIABLE_RE = re.compile(r"%[A-Za-z_][^%\s]*%")
_VARIABLE_RE = re.compile(r"\$(?:\{[^}]*\}|[A-Za-z_@*][A-Za-z0-9_]*)")


def safe_executable_argument_guard(
    executable: str, arguments: list[str], *, powershell: bool = False
) -> str | None:
    """Return why a normally safe executable needs approval for *arguments*, if it does."""
    lowered = [token.lower() for token in arguments]
    reason = None
    if executable == "find" and _FIND_EXECUTION_ARGUMENTS.intersection(lowered):
        reason = "find argument can execute, delete or write"
    elif executable == "sort" and any(map(_sort_writes, lowered)):
        reason = "sort argument writes a file or runs a program"
    elif executable == "rg" and any(
        token in _RG_LAUNCH_ARGUMENTS or token.startswith(("--pre=", "--hostname-bin="))
        for token in lowered
    ):
        reason = "rg argument runs a program"
    elif executable == "awk":
        reason = _awk_guard(arguments)
    elif executable == "sed":
        reason = sed_guard(arguments)
    else:
        reason = _state_guard(executable, arguments, lowered)
    if reason is None and executable not in {"echo", "printf"}:
        reason = _computed_option(executable, arguments, powershell=powershell)
    return reason


def _computed_option(
    executable: str, arguments: list[str], *, powershell: bool
) -> str | None:
    """An option the shell works out, so its name is not what is written here.

    ``find . -%OS:~0,0%exec`` runs ``-exec``. A variable in an option's value is the scope
    check's business.
    """
    reason = "an option the shell fills in cannot be checked"
    cmd = uses_cmd(powershell=powershell)
    variable = _CMD_VARIABLE_RE if cmd else _VARIABLE_RE
    # Programs built for a Unix shell read more arguments from the file named after `@`; rg is
    # not one of them. In PowerShell `@name` is a variable for every program.
    reads_at_files = powershell or (cmd and executable != "rg")
    for token in arguments:
        if cmd and _CMD_EDITED_VARIABLE_RE.search(token):
            return reason
        if reads_at_files and token.startswith("@") and len(token) > 1:
            return "arguments from a file or a variable cannot be checked"
        if powershell and token.startswith("("):
            return reason
        written = variable.sub("", token)
        if not written.startswith("-"):
            continue
        name = re.split(r"[=:]", token, maxsplit=1)[0]
        if variable.search(name) or (not cmd and not powershell and "{" in name):
            return reason
    return None


def _cluster_has(token: str, wanted: str, *, takes_value: str) -> bool:
    """Whether one of the single-letter options in *token* (``-ro``) is in *wanted*."""
    if token.startswith("--") or not token.startswith("-"):
        return False
    for letter in token[1:]:
        if letter in wanted:
            return True
        if letter in takes_value:
            return False
    return False


def _sort_writes(token: str) -> bool:
    # GNU takes any unambiguous start of a long option; Windows sort.exe writes with `/O`.
    return (
        _cluster_has(token, "o", takes_value="kt")
        or token.startswith(("--o", "--co"))
        or (token.startswith("/o") and "/" not in token[1:])
    )


def _awk_guard(arguments: list[str]) -> str | None:
    index = 0
    while index < len(arguments) and arguments[index].startswith("-") and arguments[index] != "-":
        token = arguments[index]
        if token == "--":
            break
        if token.startswith(_AWK_VALUE_OPTIONS):
            index += 2 if token in _AWK_VALUE_OPTIONS else 1
            continue
        if _AWK_FILE_OPTION_RE.match(token):
            return "awk program or library file is not inspectable"
        return "awk option is not known to be read-only"
    if any(_AWK_UNSAFE_RE.search(token) for token in arguments):
        return "awk program shells out, reads input, writes or loads a file"
    return None


def sed_guard(arguments: list[str]) -> str | None:
    """Why this sed call may write, run a program, or hide its script."""
    scripts: list[str] = []
    operands: list[str] = []
    index = 0
    while index < len(arguments):
        token = arguments[index]
        index += 1
        if token == "--":
            operands.extend(arguments[index:])
            break
        if not token.startswith("-") or token == "-":
            operands.append(token)
            continue
        reason, script, takes_next = _sed_option(token)
        if reason is not None:
            return reason
        if takes_next:
            if index >= len(arguments):
                return _SED_UNKNOWN_OPTION
            script = arguments[index]
            index += 1
        if script is not None:
            scripts.append(script)
    if not scripts and operands:
        scripts = operands[:1]
    # sed joins several `-e` with a line break; one that ends in a backslash goes on in the next.
    return None if all(map(_sed_script_is_harmless, scripts)) else _SED_UNSAFE


def sed_edits_in_place(arguments: list[str]) -> bool:
    """Whether any option rewrites the file, wherever it stands and whatever else is refused."""
    return any(
        token.startswith("-") and token != "-" and _sed_option(token)[0] == _SED_IN_PLACE
        for token in arguments
    )


def _sed_option(token: str) -> tuple[str | None, str | None, bool]:
    """``(reason, script, takes the next argument as the script)`` for one option word."""
    return _sed_long_option(token) if token.startswith("--") else _sed_short_options(token)


def _sed_long_option(token: str) -> tuple[str | None, str | None, bool]:
    name, has_value, value = token.partition("=")
    if name == "--expression":
        return None, value if has_value else None, not has_value
    if name in _SED_LONG_FLAGS or (name == "--line-length" and has_value):
        return None, None, False
    # GNU takes any unambiguous start of a long option.
    if "--in-place".startswith(name):
        return _SED_IN_PLACE, None, False
    return _SED_SCRIPT_FILE if "--file".startswith(name) else _SED_UNKNOWN_OPTION, None, False


def _sed_short_options(token: str) -> tuple[str | None, str | None, bool]:
    for position, letter in enumerate(token[1:], start=1):
        if letter == "e":
            rest = token[position + 1 :]
            return None, rest or None, not rest
        if letter in "iI":
            return _SED_IN_PLACE, None, False
        if letter not in _SED_FLAG_LETTERS:
            return _SED_SCRIPT_FILE if letter == "f" else _SED_UNKNOWN_OPTION, None, False
    return None, None, False


def _sed_script_is_harmless(script: str) -> bool:
    """Whether every command of *script* is known only to read, edit in memory or print."""
    if script.startswith("'"):
        return True  # cmd.exe left the quote in: sed refuses the whole script
    position: int | None = 0
    while position is not None:
        while position < len(script) and script[position] in " \t\r\n;}":
            position += 1
        if position >= len(script):
            return True
        position = _after_sed_command(script, position)
    return False


def _after_sed_command(script: str, start: int) -> int | None:
    """The index after the command at *start*, or None when it is not known to be harmless."""
    at = _after_sed_addresses(script, start)
    if at is None or at >= len(script):
        return None
    command, at = script[at], at + 1
    if command == "{":
        return at
    if command in "=dDgGhHnNpPxzFqQlL":
        while command in "qQlL" and script[at : at + 1].isdigit():
            at += 1
        return _sed_command_end(script, at)
    if command in "sy":
        return _after_sed_substitute(script, at, flags=command == "s")
    return _after_sed_line_command(script, command, at)


def _after_sed_line_command(script: str, command: str, at: int) -> int | None:
    """A comment, a label, or text to add."""
    line_end = script.find("\n", at)
    line_end = len(script) if line_end < 0 else line_end
    if command in ":btT":
        # GNU ends a label at a space and reads the next command there: `:a e id` (JB-572).
        label = _SED_LABEL_RE.match(script, at)
        return _sed_command_end(script, label.end()) if label else None
    # A backslash would carry added text into the next line.
    if command == "#" or (command in "aic" and "\\" not in script[at:line_end]):
        return line_end
    return None


def _sed_command_end(script: str, at: int) -> int | None:
    match = _SED_COMMAND_END_RE.match(script, at)
    return match.end() if match else None


def _after_sed_substitute(script: str, at: int, *, flags: bool) -> int | None:
    if at >= len(script) or script[at] in "\\\n":
        return None
    delimiter = script[at]
    pattern_end = _after_delimited(script, at + 1, delimiter)
    if pattern_end is None:
        return None
    text_end = _after_delimited(script, pattern_end, delimiter, regex=False)
    if text_end is None:
        return None
    if flags:
        match = _SED_SUBSTITUTE_FLAGS_RE.match(script, text_end)
        text_end = match.end() if match else text_end
    return _sed_command_end(script, text_end)


def _after_delimited(script: str, at: int, delimiter: str, *, regex: bool = True) -> int | None:
    start = at
    while at < len(script):
        if script[at] == "\\":
            at += 2
            continue
        if script[at] == delimiter:
            # GNU ends the pattern here even inside `[...]`; BSD does not. Then nothing is certain.
            body = script[start:at]
            if regex and body.rfind("[") > body.rfind("]"):
                return None
            return at + 1
        at += 1
    return None


def _after_sed_addresses(script: str, at: int) -> int | None:
    found = _after_sed_address(script, at)
    if found is None:
        return None
    if found > at and script[found : found + 1] == ",":
        second = _after_sed_address(script, _after_blanks(script, found + 1))
        if second is None:
            return None
        found = second
    found = _after_blanks(script, found)
    while script[found : found + 1] == "!":
        found = _after_blanks(script, found + 1)
    return found


def _after_blanks(script: str, at: int) -> int:
    while at < len(script) and script[at] in " \t":
        at += 1
    return at


def _after_sed_address(script: str, at: int) -> int | None:
    """The index after one address (*at* itself when there is none), or None when unreadable."""
    number = _SED_ADDRESS_NUMBER_RE.match(script, at)
    if number:
        return number.end()
    if script[at : at + 1] == "/":
        end = _after_delimited(script, at + 1, "/")
    elif script[at : at + 1] == "\\" and at + 1 < len(script):
        end = _after_delimited(script, at + 2, script[at + 1])
    else:
        return at
    while end is not None and script[end : end + 1] in ("I", "M"):
        end += 1
    return end


def _state_guard(executable: str, arguments: list[str], lowered: list[str]) -> str | None:
    """Allowlisted names whose arguments write, launch or set state (row 102 review). ack is
    off the allowlist: a project .ackrc can set its pager and launch a program."""
    options_end = arguments.index("--") if "--" in arguments else len(arguments)
    positional = [t for t in arguments[:options_end] if not t.startswith("-")]
    positional += arguments[options_end + 1 :]
    if executable == "uniq" and len(positional) > 1:
        return "uniq writes its second file operand"
    if executable == "ag" and any(t.startswith("--pa") for t in lowered):
        return "ag pager runs a program"
    compile_flag = any(t[:1] == "-" and t[1:2] != "-" and "C" in t for t in arguments)
    if executable == "file" and (compile_flag or any(t.startswith("--co") for t in lowered)):
        return "file -C writes a compiled magic file"
    sets = any(t.startswith(("-s", "-f", "-b", "--s", "--f", "--b")) for t in lowered)
    if executable == "hostname" and (positional or sets):
        return "hostname argument sets the host name"
    if executable == "date" and (sets or any(re.fullmatch(r"\d[\d.:/-]*", t) for t in positional)):
        return "date argument sets the system date"
    return None


__all__ = ["safe_executable_argument_guard", "sed_guard"]
