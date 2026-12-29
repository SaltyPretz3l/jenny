# new-test-file: covers the new shell_words and shell_argument_guards modules (JB-476); the shell
# classifier's own test files are past the 600-line cap.
"""What a program is given, and the arguments that turn a read-only one into something else."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from sidecar.ai.tools.builtins import (
    shell_command_args,
    shell_command_split,
    shell_security_tokens,
    shell_words,
)
from sidecar.ai.tools.builtins.shell_argument_guards import sed_guard
from sidecar.ai.tools.builtins.shell_path_sensitive import expand_posix_braces
from sidecar.ai.tools.builtins.shell_security import (
    CommandVerdict,
    classify_command,
    find_destructive_executable,
)


@pytest.fixture(params=["nt", "posix"])
def platform(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> str:
    """Each case under both shells, whichever one the suite runs on."""
    for module in (shell_command_args, shell_command_split, shell_security_tokens, shell_words):
        monkeypatch.setattr(module, "os", SimpleNamespace(name=request.param))
    return str(request.param)


def _allowed(command: str) -> bool:
    return classify_command(command).verdict is CommandVerdict.ALLOWED


@pytest.mark.parametrize(
    "command",
    [
        # sed: a script that runs or writes, however it is joined to its option.
        'sed -e"1e whoami" README.md',
        'sed --expression="s/.*/id/e" README.md',
        "sed s/a/b/ge README.md",
        "sed wout.txt README.md",
        'sed "s/x/y/;w out" f',
        'sed "1,/x/{s/a/b/;e id" f',
        "sed -fscript.sed README.md",
        "sed -nf script.sed README.md",
        'sed -""i s/a/b/ f',
        # sort: its output file, also inside a cluster or a shortened long option.
        "sort -oout.txt README.md",
        "sort -ro out.txt README.md",
        "sort --outp=x README.md",
        "cd x && sort -oq README.md",
        # Quotes and carets inside an option.
        'find . -""delete',
        'find . "-"delete',
        'find . -""exec sh -c id ;',
        'rg --""pre=evil.sh foo',
        'ag --""pager=evil x',
        # Git's options before the subcommand.
        'git -"c"core.pager=evil log',
        'git -c"core.pager=evil" log',
        "git -p log",
        "git --exec-path=x log",
        "uniq a -- -b",
        """awk 'BEGIN{sy's'tem("id")}' f""",
    ],
)
def test_an_argument_that_runs_or_writes_asks(platform: str, command: str) -> None:
    assert not _allowed(command), command


@pytest.mark.parametrize(
    "command",
    [
        "sort /^o pwned.txt README.md",
        "find . -%OS:~0,0%exec sh",
        'find . -name \\" -exec sh -c id \\;',
        "sort @args",
        "grep x @args",
    ],
)
def test_what_only_cmd_rewrites_asks(monkeypatch: pytest.MonkeyPatch, command: str) -> None:
    for module in (shell_command_args, shell_command_split, shell_security_tokens, shell_words):
        monkeypatch.setattr(module, "os", SimpleNamespace(name="nt"))
    assert not _allowed(command), command
    assert _allowed('rg -n "@property" src')  # rg takes `@name` as it is written


@pytest.mark.parametrize(
    "command",
    [
        'sed "s/a/b/g" f',
        'sed -n "1,20p" f',
        'sed -n "/foo/,/bar/p" f',
        'sed -E "s/(a+)b/[x]/gI;s,/,_,2p" f',
        "sed -e s/a/b/ -e 5q f",
        "sed 5q f",
        "sort -k1,1 -u f",
        "sort -t, -k2 f",
        'find . -name "*.py" -type f',
        'grep -rn --include="*.py" foo .',
        'rg -g"*.py" foo',
        'rg "a|b" src',
        "git -C sub status",
        "git --no-pager log -5",
        "git -P log",
        'git log --since="2 weeks ago"',
        "git log --format=%h -n 5",
        "cut -d/ -f1 f",
        "uniq -c f",
    ],
)
def test_an_ordinary_read_still_runs_unasked(platform: str, command: str) -> None:
    assert _allowed(command), (command, classify_command(command).reason)


@pytest.mark.parametrize(
    "command",
    ['find . -""delete', "git -P clean -fd", "git --exec-path=x reset --hard", 'd""el x', "del x"],
)
def test_a_deletion_is_seen_through_quotes_and_global_options(platform: str, command: str) -> None:
    assert find_destructive_executable(command) is not None, command


@pytest.mark.parametrize(
    "command",
    ["d^el important.txt", "del/q x", "@del x", "cmd/c del x", "cmd /q/cdel x", 'cmd /""c del x',
     "echo ok & r^d /s x"],
)
def test_a_deletion_is_seen_as_cmd_reads_it(
    monkeypatch: pytest.MonkeyPatch, command: str
) -> None:
    for module in (shell_command_args, shell_command_split, shell_security_tokens, shell_words):
        monkeypatch.setattr(module, "os", SimpleNamespace(name="nt"))
    assert find_destructive_executable(command) is not None, command


@pytest.mark.parametrize(
    "command",
    ["echo hi", "npm run del", 'git commit -m "del x"', "grep del f", "find . -name x"],
)
def test_a_word_that_only_names_a_deletion_is_not_one(platform: str, command: str) -> None:
    assert find_destructive_executable(command) is None, command


@pytest.mark.parametrize(("value", "written"), [
    ("{01..03}", "01 02 03"), ("x{1..03}", "x01 x02 x03"), ("{-01..2}", "-01 000 001 002"), ("{+01..2}", "1 2"),
    ("{-0..2}", "0 1 2"), ("{1..-02}", "001 000 -01 -02"), ("{0..10..5}", "0 5 10"), ("{001..200}", "001 200"),
])
def test_a_padded_brace_sequence_is_written_out_as_bash_does(value: str, written: str) -> None:
    """JB-609: checked against bash 5.3; a range too long to write out answers with its ends."""
    assert expand_posix_braces(value) == written.split()


@pytest.fixture
def posix(monkeypatch: pytest.MonkeyPatch) -> None:
    for module in (shell_command_args, shell_command_split, shell_security_tokens, shell_words):
        monkeypatch.setattr(module, "os", SimpleNamespace(name="posix"))


@pytest.mark.usefixtures("posix")
@pytest.mark.parametrize(
    "command",
    [
        "find . -name x {-delete,-print}", "find . {-exec,rm,{},+}", "sed -e p {-i,} f",
        "sort {-o,out} f", "awk {-f,x.awk} f", "sort -{r,o}out f", "echo {1..9}{1..9}{1..9}",
        "echo " + "{a..a}" * 2000,
        "{rm,-rf,x}", "find . {a},-delete}", "sort {x},-o} f", "find . {a..foo}{x,y},-delete}",
        # JB-589: a sequence inside a brace that is only text, one with a step of zero, one we cannot read.
        "uniq {{a..b}}", "uniq {x..y..0}", "uniq {a..foo}", "uniq {1..2..+-1}",
    ],
)
def test_a_brace_list_is_judged_as_bash_writes_it_out(command: str) -> None:
    """JB-573."""
    assert not _allowed(command), command


@pytest.mark.usefixtures("posix")
def test_a_deletion_is_seen_in_a_brace_list_and_a_plain_list_still_runs() -> None:
    for command in ("find . {-delete,-print}", "sed {-i,-e} p f", "{rm,x}", "echo {1..9}{1..9}{1..9}"):
        assert find_destructive_executable(command) is not None, command
    assert find_destructive_executable("rm {1..9}{1..9}{1..9}") == "rm"
    for command in ("cat src/{a,b}.py", "find . -name {}", "echo a{b}c,d", "grep -rn {foo,src}", "echo {1..100}", "grep '{a,-b}' f",
                    "grep '{a..b}' f", "git log {a}..{b}", "cat {{a,b}}"):
        assert _allowed(command), command
        assert find_destructive_executable(command) is None, command


def test_cmd_offers_every_reading_and_other_shells_one(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(shell_words, "os", SimpleNamespace(name="nt"))
    values = [reading.values for reading in shell_words.shell_word_readings("a 'b c'", powershell=False)]
    assert ["a", "b c"] in values
    assert ["a", "'b", "c'"] in values
    monkeypatch.setattr(shell_words, "os", SimpleNamespace(name="posix"))
    assert [r.values for r in shell_words.shell_word_readings("a 'b c'", powershell=False)] == [
        ["a", "b c"]
    ]
    assert shell_words.shell_word_readings("a 'b", powershell=False) == []


def test_a_caret_that_moves_a_quote_is_not_guessed_at(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(shell_words, "os", SimpleNamespace(name="nt"))
    assert shell_words.shell_text("d^el x", powershell=False) == "del x"
    assert shell_words.shell_text("echo a ^& b", powershell=False) == "echo a ^& b"
    assert shell_words.shell_text('echo "a^b"', powershell=False) == 'echo "a^b"'
    assert shell_words.shell_text('echo ^" & del x ^"', powershell=False) is None
    monkeypatch.setattr(shell_words, "os", SimpleNamespace(name="posix"))
    assert shell_words.shell_text("d^el x", powershell=False) == "d^el x"
    assert shell_words.shell_text("echo $'a\\'b'", powershell=False) is None


@pytest.mark.parametrize(
    "script",
    ["s/a/b/w out", "s/a/b/e", "r .env", "R f", "W out", "1!e id", "$!{e id\n}", "y/a/b/;e id",
     "/a\\/b/e", "s|a|b|;e", "\\,a,e id", "a text\ne id", "v", "F;e",
     # JB-572: a label ends at a space.
     ":a e id", ":a\te id", "t a w out\n:a", "b a e id;:a", "1!b a e id;:a", "T w out", ":a\fe id"],
)
def test_the_sed_reader_finds_every_command_that_runs_reads_or_writes(script: str) -> None:
    assert sed_guard([script, "f"]) is not None, script


@pytest.mark.parametrize(
    "script",
    ["s/a/b/2p", ":a;N;$!ba;s/\\n/ /g", "/^#/d;/^$/d", "1~2d", "y/abc/xyz/", "\\,a,d", "$=",
     "s/w/e/", "/x/I,+3p", "10q", ": a ;N;ba", "/x/{s/a/b/;t end};p;:end", "$!{N;b a\n};:a # again"],
)
def test_the_sed_reader_lets_plain_editing_through(script: str) -> None:
    assert sed_guard([script, "f"]) is None, script
