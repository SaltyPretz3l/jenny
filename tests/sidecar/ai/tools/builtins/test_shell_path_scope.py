"""Security review 2026-10-25 item 1: allowed shell reads must not reach outside the root."""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from sidecar.ai.tools.builtins.shell_path_scope import find_out_of_root_argument
from tests.sidecar._platform_skips import make_dir_link, windows_only


@pytest.fixture
def root(tmp_path: Path) -> Path:
    workspace = tmp_path / "workspace"
    (workspace / "src").mkdir(parents=True)
    (tmp_path / "secret.txt").write_text("secret", encoding="utf-8")
    return workspace


@pytest.mark.parametrize(
    "command",
    [
        "cat src/app.py",
        "type src\\app.py",
        "ls src/../src",
        "git log --oneline main..HEAD",
        "git log --format=%h%n -5",
        "dir /s /b",
        "grep -rn TODO .",
        "curl https://example.test/../x",
        "findstr /c:needle src\\app.py",
    ],
)
def test_inside_root_arguments_pass(root: Path, command: str) -> None:
    assert find_out_of_root_argument(command, root=str(root), windows=True) is None


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("cat ../secret.txt", "../secret.txt"),
        ("type ..\\..\\secret", "..\\..\\secret"),
        ("type %USERPROFILE%\\.ssh\\id_rsa", "%USERPROFILE%\\.ssh\\id_rsa"),
        ("type %USERPROFILE%", "%USERPROFILE%"),
        ("type \"..\\secret.txt\"", "..\\secret.txt"),
        ("sort < ..\\secret.txt", "..\\secret.txt"),
        ("grep --file=../secret.txt x", "../secret.txt"),
        ("echo ok && type ..\\secret.txt", "..\\secret.txt"),
        ("type \\\\203.0.113.7\\share\\x", "\\\\203.0.113.7\\share\\x"),
        ("type /Windows/win.ini", "/Windows/win.ini"),
    ],
)
def test_outside_root_arguments_are_named(root: Path, command: str, expected: str) -> None:
    assert find_out_of_root_argument(command, root=str(root), windows=True) == expected


def test_an_absolute_path_outside_the_root_is_named(root: Path) -> None:
    secret = str(root.parent / "secret.txt")
    assert find_out_of_root_argument(f'type "{secret}"', root=str(root)) == secret
    inside = str(root / "src" / "app.py")
    assert find_out_of_root_argument(f'type "{inside}"', root=str(root)) is None


def test_cwd_is_the_base_for_relative_arguments(root: Path) -> None:
    assert find_out_of_root_argument("cat ../README.md", root=str(root), cwd="src") is None
    assert find_out_of_root_argument("cat ../../secret.txt", root=str(root), cwd="src") == "../../secret.txt"


@pytest.mark.parametrize(
    ("command", "expected"),
    [("cat $HOME/.ssh/id_rsa", "$HOME/.ssh/id_rsa"), ("cat ~/.ssh/id_rsa", "~/.ssh/id_rsa"),
     ("cat /etc/passwd", "/etc/passwd")],
)
def test_posix_shell_variables_and_home_are_named(root: Path, command: str, expected: str) -> None:
    assert find_out_of_root_argument(command, root=str(root), windows=False) == expected


def test_powershell_variables_are_named_but_pipeline_items_are_not(root: Path) -> None:
    assert find_out_of_root_argument(
        "Get-Content $env:USERPROFILE\\.ssh\\id_rsa", root=str(root), powershell=True, windows=True,
    ) == "$env:USERPROFILE\\.ssh\\id_rsa"
    assert find_out_of_root_argument(
        "Get-ChildItem src | Where-Object { $_.Length -gt 0 }", root=str(root), powershell=True, windows=True,
    ) is None


def test_cmd_leaves_tilde_alone(root: Path) -> None:
    assert find_out_of_root_argument("type ~\\notes.txt", root=str(root), windows=True) is None


def test_a_link_inside_the_root_that_points_outside_is_named(root: Path) -> None:
    outside = root.parent / "outside"
    outside.mkdir()
    make_dir_link(root / "escape", outside)
    (outside / "x").write_text("secret", encoding="utf-8")
    assert find_out_of_root_argument(f"cat escape{os.sep}x", root=str(root)) == f"escape{os.sep}x"
    assert find_out_of_root_argument(f'type "{root / "escape" / "x"}"', root=str(root)) is not None


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("sort 0<C:\\Windows\\win.ini", "C:\\Windows\\win.ini"),
        ("grep x a<C:\\Windows\\win.ini", "C:\\Windows\\win.ini"),
        ("grep x<C:\\Windows\\win.ini", "C:\\Windows\\win.ini"),
        ("type ^C:\\Windows\\win.ini", "C:\\Windows\\win.ini"),
        ("type C^:\\Windows\\win.ini", "C:\\Windows\\win.ini"),
        ("type %SystemRoot:~0,2%\\Windows\\win.ini", "%SystemRoot:~0,2%\\Windows\\win.ini"),
        ("ls -Path:C:\\x", "C:\\x"),
        ("grep -epattern ..\\secret.txt", "..\\secret.txt"),
        ("grep -f..\\secret.txt x", "..\\secret.txt"),
        ("grep -fdev\\..\\..\\secret.txt x", "dev\\..\\..\\secret.txt"),
    ],
)
def test_review_bypasses_are_named(root: Path, command: str, expected: str) -> None:
    assert find_out_of_root_argument(command, root=str(root), windows=True) == expected


@pytest.mark.parametrize("command", [
    "ls Env:", "dir HKLM:\\SOFTWARE", "Get-Content Cert:\\CurrentUser\\My",
    # JB-642: a drive with a digit in its name, and the long name of a provider.
    "Get-Content X1:\\a.txt", "gc Microsoft.PowerShell.Core\\FileSystem::C:\\Windows\\win.ini",
    # JB-681: with a forward slash, and as one word with its parameter.
    "gc Microsoft.PowerShell.Core/FileSystem::C:\\Windows\\win.ini",
    "gc -LiteralPath:FileSystem::C:\\Windows\\win.ini",
    "gc -LiteralPath:Microsoft.PowerShell.Core/FileSystem::C:\\Windows\\win.ini",
])
def test_powershell_provider_drives_are_named(root: Path, command: str) -> None:
    assert find_out_of_root_argument(command, root=str(root), powershell=True, windows=True) is not None


@pytest.mark.parametrize(
    "command",
    [
        'grep -rn "/api/users" src',
        "sed -n '/foo/,/bar/p' src/app.py",
        "awk '/err/ {print}' src/app.py",
        "git log --grep=^fix",
        'grep -ne"\\bfoo" src\\app.py',
        'rg -e"\\.ts$" src',
        'findstr /i "/a/b" src\\app.py',
    ],
)
def test_pattern_operands_and_carets_do_not_prompt(root: Path, command: str) -> None:
    assert find_out_of_root_argument(command, root=str(root), windows=True) is None


def test_a_very_long_command_asks_instead_of_resolving_every_word(root: Path) -> None:
    command = "cat " + " ".join(f"src/f{i}.txt" for i in range(600))
    assert find_out_of_root_argument(command, root=str(root)) == "more than 512 arguments"


def test_without_a_bound_root_every_path_argument_is_named() -> None:
    assert find_out_of_root_argument("cat ../x", root=None) == "../x"
    assert find_out_of_root_argument("git status", root=None) is None


# ── cd segments (2026-12-11 session review: every card was a `cd /d <root> && ...` read) ──


def test_a_cd_into_the_root_keeps_later_reads_inside(root: Path) -> None:
    command = f"cd /d {root} && git show HEAD -- src/app.py"
    assert find_out_of_root_argument(command, root=str(root), windows=True) is None
    assert find_out_of_root_argument("cd src && type app.py", root=str(root), windows=True) is None


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("cd .. && type secret.txt", ".."),
        ("cd /d C:\\Windows && type win.ini", "C:\\Windows"),
        ("cd %USERPROFILE% && type .ssh\\id_rsa", "%USERPROFILE%"),
        ("cd src && type ..\\..\\secret.txt", "..\\..\\secret.txt"),
    ],
)
def test_a_cd_out_of_the_root_is_named(root: Path, command: str, expected: str) -> None:
    assert find_out_of_root_argument(command, root=str(root), windows=True) == expected


def test_a_relative_name_after_cd_is_resolved_in_the_new_directory(root: Path) -> None:
    # `escape` exists only under src/, so resolving from the root alone would miss the link.
    outside = root.parent / "outside"
    outside.mkdir()
    make_dir_link(root / "src" / "escape", outside)
    assert find_out_of_root_argument("cd src && type escape", root=str(root), windows=True) == "escape"
    assert find_out_of_root_argument("cd s^rc && type escape", root=str(root), windows=True) == "escape"
    assert find_out_of_root_argument("cd src && cd escape && dir", root=str(root), windows=True) == "escape"


def test_many_cd_segments_ask_instead_of_branching(root: Path) -> None:
    command = "cd a && cd b && cd c && cd d && dir"
    assert find_out_of_root_argument(command, root=str(root), windows=True) == "more than 8 directories to check"


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("findstr /c:foo C:\\Windows\\win.ini", "C:\\Windows\\win.ini"),
        ("type README.md | findstr /v /c:x C:\\Windows\\win.ini", "C:\\Windows\\win.ini"),
        ("findstr /c:foo \\\\server\\share\\x", "\\\\server\\share\\x"),
        ("findstr /off foo C:\\x", "C:\\x"),
        ("dir %=C:%\\", "%=C:%\\"),
    ],
)
def test_findstr_pattern_options_and_drive_cwd_variables_are_checked(
    root: Path, command: str, expected: str
) -> None:
    # 2026-12-11 security review: `/c:` holds the pattern, so the first operand is a file.
    assert find_out_of_root_argument(command, root=str(root), windows=True) == expected


@pytest.mark.parametrize(
    ("command", "windows", "powershell"),
    [("git log -3 2>nul", True, False), ("type nul", True, False),
     ("git log -3 2>/dev/null", False, False), ("Get-Content x > $null", True, True)],
)
def test_the_null_device_is_not_a_path(root: Path, command: str, windows: bool, powershell: bool) -> None:
    assert find_out_of_root_argument(
        command, root=str(root), windows=windows, powershell=powershell) is None


def test_another_shells_null_device_is_an_ordinary_path(root: Path) -> None:
    assert find_out_of_root_argument("type /dev/null", root=str(root), windows=True) == "/dev/null"


@pytest.mark.parametrize(
    "command",
    [
        "cat .env",
        "head .env",
        "type .env",
        "grep -r KEY .env",
        "cat config/private.key",
        "cat .aws/credentials",
        "cat .codex/auth.json",
        "git show HEAD:.env",
        "cd .aws && cat notes.txt",
    ],
)
def test_jb068_sensitive_paths_escalate_allowed_commands_to_approval(
    root: Path, command: str
) -> None:
    from sidecar.ai.tools.builtins.shell_path_scope import escalate_out_of_root
    from sidecar.ai.tools.builtins.shell_security import CommandVerdict, classify_command

    verdict = escalate_out_of_root(
        classify_command(command), root=str(root), cwd=None, powershell=False
    )
    assert verdict.verdict is CommandVerdict.NEEDS_APPROVAL
    assert "sensitive path" in verdict.reason


def test_jb068_ordinary_in_root_reads_remain_allowed(root: Path) -> None:
    from sidecar.ai.tools.builtins.shell_path_scope import escalate_out_of_root
    from sidecar.ai.tools.builtins.shell_security import CommandVerdict, classify_command

    for command in (
        "cat README.md",
        "grep -r hello src/app.py",
        "git status",
        # JB-098: core tier applies inside the workspace (never broad/external tier).
        "cat locales/en/auth.json",
        "cat src/.config/app.json",
        "cat docs/secret-santa.md",
        "grep x tests/test_credentials.py",
    ):
        verdict = escalate_out_of_root(
            classify_command(command), root=str(root), cwd=None, powershell=False
        )
        assert verdict.verdict is CommandVerdict.ALLOWED, command


def test_jb068_wildcard_matching_sensitive_file_escalates_while_code_glob_stays_allowed(
    root: Path,
) -> None:
    from sidecar.ai.tools.builtins.shell_path_scope import escalate_out_of_root
    from sidecar.ai.tools.builtins.shell_security import CommandVerdict, classify_command

    (root / ".env").write_text("SECRET=1\n", encoding="utf-8")
    (root / "config").mkdir(exist_ok=True)
    (root / "config" / "server.key").write_text("k: v\n", encoding="utf-8")
    (root / "README.md").write_text("hi\n", encoding="utf-8")
    for command in ("cat .en*", "head .en?", "cat config/ser*"):
        verdict = escalate_out_of_root(
            classify_command(command), root=str(root), cwd=None, powershell=False
        )
        assert verdict.verdict is CommandVerdict.NEEDS_APPROVAL, command
    allowed = escalate_out_of_root(
        classify_command("cat *.md"), root=str(root), cwd=None, powershell=False
    )
    assert allowed.verdict is CommandVerdict.ALLOWED


def test_jb094_directory_implicit_windows_glob_and_quote_split_bypasses_escalate(
    root: Path,
) -> None:
    from sidecar.ai.tools.builtins.shell_path_scope import find_sensitive_argument
    from sidecar.ai.tools.builtins.shell_security import CommandVerdict
    from sidecar.ai.tools.read_only_command_grant import (
        READ_ONLY_SENSITIVE_PATH_REFUSAL,
        read_only_command_refusal,
    )

    (root / ".env").write_text("KEY=secret\n", encoding="utf-8")
    (root / "sub").mkdir(exist_ok=True)
    (root / "sub" / ".env").write_text("KEY=subsecret\n", encoding="utf-8")
    (root / "src" / "app.py").write_text("print('ok')\n", encoding="utf-8")

    # Directory, value-flag, recursive-glob, and implicit operands when .env exists.
    for command in (
        "grep -r KEY .",
        "grep -r KEY",
        "grep -r -e KEY",
        "rg -uu KEY",
        "rg --hidden -e KEY",
        "rg --hidden -m 5 KEY",
        "grep -r KEY *",
        "findstr /s KEY *",
    ):
        assert find_sensitive_argument(command, root=str(root), windows=True) is not None, command
    # Windows cmd.exe glob matches dotfiles; quote/escape splitting unquotes to .env.
    assert find_sensitive_argument("type *env", root=str(root), windows=True) is not None
    assert find_sensitive_argument("type *", root=str(root), windows=True) is not None
    assert find_sensitive_argument('cat ".e"nv', root=str(root), windows=True) is not None
    assert find_sensitive_argument("cat '.e'nv", root=str(root), windows=False) is not None
    assert find_sensitive_argument(r"cat \.env", root=str(root), windows=False) is not None

    # Review finding 1: quote-joined out-of-root paths must still be caught by find_out_of_root_argument.
    assert find_out_of_root_argument('cat "/etc"/passwd', root=str(root), windows=False) is not None
    assert find_out_of_root_argument('cat ".."/secret', root=str(root), windows=False) is not None
    assert (
        find_out_of_root_argument('type "C:"\\Windows\\win.ini', root=str(root), windows=True)
        is not None
    )

    # Clean subdirectories and default rg (which skips dotfiles) stay allowed.
    assert find_sensitive_argument("grep -r KEY src", root=str(root), windows=True) is None
    assert find_sensitive_argument("rg KEY", root=str(root), windows=True) is None

    # JB-098: read-only mode explains sensitive-path refusal accurately.
    refusal = read_only_command_refusal(
        CommandVerdict.NEEDS_APPROVAL, reason="argument references a sensitive path: .env"
    )
    assert refusal == READ_ONLY_SENSITIVE_PATH_REFUSAL
    assert "change files or run programs" not in refusal


def test_jb112_jb116_jb122_ag_git_grep_diff_posix_escapes_build_dir_and_exact_credentials(
    root: Path,
) -> None:
    from sidecar.ai.tools.builtins.shell_path_scope import (
        escalate_out_of_root,
        find_sensitive_argument,
    )
    from sidecar.ai.tools.builtins.shell_security import CommandVerdict, classify_command

    # JB-112 / JB-136: ag --hidden / rg --hidden scan build/ when not gitignored.
    (root / "build").mkdir(exist_ok=True)
    (root / "build" / ".env").write_text("SECRET=build-env\n", encoding="utf-8")
    (root / "docs").mkdir(exist_ok=True)
    assert find_sensitive_argument("ag --hidden KEY", root=str(root), windows=False) is not None
    assert find_sensitive_argument("rg --hidden KEY", root=str(root), windows=False) is not None
    assert find_sensitive_argument("ag -u KEY", root=str(root), windows=False) is not None
    assert find_sensitive_argument("grep -r KEY .", root=str(root), windows=False) is not None
    assert find_sensitive_argument("rg -uu KEY .", root=str(root), windows=False) is not None
    assert find_sensitive_argument("diff -rN docs .", root=str(root), windows=False) is not None
    assert find_sensitive_argument("cat $'.env'", root=str(root), windows=False) is not None
    assert find_sensitive_argument('cat $".env"', root=str(root), windows=False) is not None
    assert find_sensitive_argument("cat .e{n,}v", root=str(root), windows=False) is not None
    assert classify_command("git grep --no-index KEY").verdict is CommandVerdict.NEEDS_APPROVAL
    assert classify_command("git grep --no-inde KEY").verdict is CommandVerdict.NEEDS_APPROVAL
    assert classify_command("git grep --untrac KEY").verdict is CommandVerdict.NEEDS_APPROVAL
    assert classify_command("git diff --no-index a b").verdict is CommandVerdict.NEEDS_APPROVAL
    assert classify_command("git diff --no-inde a b").verdict is CommandVerdict.NEEDS_APPROVAL

    # JB-132: raw git blob/patch dumps escalate in shell.
    for cmd in ("git show abc1234", "git show HEAD", "git cat-file -p abc1234", "git log -p"):
        assert classify_command(cmd).verdict is CommandVerdict.NEEDS_APPROVAL, cmd

    # JB-122 / JB-143: exact credential filenames escalate while ordinary docs stay allowed.
    for cmd in (
        "cat config/secrets.yml",
        "cat credentials.json",
        "cat client_secret.json",
        "cat secrets.json",
        "cat credentials.yml",
        "cat service-account.json",
    ):
        verdict = escalate_out_of_root(classify_command(cmd), root=str(root), cwd=None, powershell=False)
        assert verdict.verdict is CommandVerdict.NEEDS_APPROVAL, cmd

    # JB-145: benign numeric brace ranges > 64 do not false-positive as sensitive.
    assert find_sensitive_argument("echo {1..100}", root=str(root), windows=False) is None
    assert find_sensitive_argument("for i in {1..100}", root=str(root), windows=False) is None
    assert find_sensitive_argument("cat .env.{1..100}", root=str(root), windows=False) is not None
    # JB-589: bash writes `.env` out for each of these.
    for word in (".en{v..v..0}", "{a..foo}/../.en{v,w}", "{z/.en{v,w}", "{z{,/.en{v,w}}"):
        assert find_sensitive_argument(f"cat {word}", root=str(root), windows=False) is not None, word

    assert find_sensitive_argument("cat id_ed{25500..25600}", root=str(root), windows=False) is not None
    for folder in (".ssh", ".aws", ".gnupg"):
        assert find_sensitive_argument(f"cat {folder}/cacert.pem", root=str(root), windows=False) is not None
    # Directory rules may only prune at the scope where they are proven.
    (root / ".git").mkdir(exist_ok=True)
    (root / ".gitignore").write_text("build/\n", encoding="utf-8")
    assert find_sensitive_argument("ag --hidden KEY", root=str(root), windows=False) is None
    assert find_sensitive_argument("rg --hidden KEY", root=str(root), windows=False) is None
    assert find_sensitive_argument("ag -u KEY", root=str(root), windows=False) is not None
    (root / "build" / ".env").unlink()
    venv_cert = root / ".venv" / "lib" / "certifi"
    venv_cert.mkdir(parents=True, exist_ok=True)
    # JB-168: a cacert.pem holding a private key or arbitrary text still escalates.
    (venv_cert / "cacert.pem").write_text("PRIVATE KEY", encoding="utf-8")
    assert find_sensitive_argument("grep -r foo .", root=str(root), windows=False) is not None
    # JB-191: a verified public-cert-only certifi cacert.pem does not false-positive grep -r.
    (venv_cert / "cacert.pem").write_text(
        "# Issuer: CN=Example Root CA\n"
        "-----BEGIN CERTIFICATE-----\n"
        "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA\n"
        "-----END CERTIFICATE-----\n",
        encoding="utf-8",
    )
    assert find_sensitive_argument("grep -r foo .", root=str(root), windows=False) is None
    # JB-191 + directory safety: git show HEAD -- dir.d escalates when dir.d is a real directory
    # (including quoted "--"), and a pre-subcommand "--" never crashes.
    (root / "dir.d").mkdir(exist_ok=True)
    assert find_sensitive_argument("git show HEAD -- dir.d", root=str(root), windows=False) is not None
    assert find_sensitive_argument('git show HEAD "--" dir.d', root=str(root), windows=False) is not None
    assert find_sensitive_argument("git -C -- show HEAD", root=str(root), windows=False) is None


@windows_only("a junction is the link Python does not report as a symlink")
def test_a_junction_out_of_the_workspace_escalates_a_following_search(root: Path) -> None:
    from sidecar.ai.tools.builtins.shell_path_scope import find_sensitive_argument

    # Nothing sensitive by name outside: only the junction leading out is the reason (JB-459).
    outside = root.parent / "outside"
    outside.mkdir()
    (outside / "notes.txt").write_text("KEY", encoding="utf-8")
    assert find_sensitive_argument("findstr /s KEY *", root=str(root), windows=True) is None
    make_dir_link(root / "src" / "door", outside)
    assert find_sensitive_argument("findstr /s KEY *", root=str(root), windows=True) is not None
    assert find_sensitive_argument("grep -r KEY .", root=str(root), windows=True) is None


@pytest.mark.parametrize(("command", "ignore", "rule", "folder"), [
    ("rg --hidden KEY", ".gitignore", "/dist/", "nested/dist"),
    ("rg --hidden KEY", ".gitignore", "dist/\n!dist/", "dist"),
    ("ag --hidden KEY", ".rgignore", "dist/", "dist"),
])
def test_search_ignore_rules_cannot_hide_credentials(root: Path, command: str, ignore: str, rule: str, folder: str) -> None:
    from sidecar.ai.tools.builtins.shell_path_scope import find_sensitive_argument

    (root / ".git").mkdir(exist_ok=True)
    (root / ignore).write_text(rule)
    (root / folder).mkdir(parents=True, exist_ok=True)
    (root / folder / ".env").write_text("KEY")
    assert find_sensitive_argument(command, root=str(root), windows=False) is not None


@pytest.mark.parametrize("command", [
    "git -C../other log", "sort -o../pwned f", "grep -f../words f", 'git -"C"../other log',
])
def test_a_path_joined_to_its_option_is_still_a_path(root: Path, command: str) -> None:
    """JB-476: ``-C../other`` is one word to the shell and two to the program."""
    assert find_out_of_root_argument(command, root=str(root)) is not None, command


@pytest.mark.parametrize("command", ["cut -d/ -f1 a", "sort -t/ a", "ls -la", "grep -rn foo .", "sort -k1,1 a"])
def test_an_option_with_a_plain_value_is_not_a_path(root: Path, command: str) -> None:
    assert find_out_of_root_argument(command, root=str(root)) is None, command


@pytest.mark.parametrize("command", ["grep -f.env x f", "rg -f.env x", "jq -f.env -n", "grep -rf.env f", "grep -nf .env f"])
def test_a_private_file_joined_to_its_option_is_named(root: Path, command: str) -> None:
    from sidecar.ai.tools.builtins.shell_path_scope import find_sensitive_argument

    assert find_sensitive_argument(command, root=str(root)) is not None, command
