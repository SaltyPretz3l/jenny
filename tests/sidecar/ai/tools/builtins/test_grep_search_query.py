"""``grep_search`` query shaping (row 108): the ``definitions`` search and file tiers."""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from sidecar.ai.error_codes import CMP_TOOL_INVALID_PATH
from sidecar.ai.tools.builtins import grep_search as grep_module
from sidecar.ai.tools.builtins.grep_search_query import (
    TIER_GENERATED,
    TIER_SOURCE,
    TIER_TEST,
    candidate_tier,
    definition_name,
    definition_pattern,
    is_definition_name,
)
from sidecar.ai.tools.catalog import manifest_descriptors
from sidecar.ai.tools.contracts import ToolExecutionFailure, validate_tool_arguments
from sidecar.ai.tools.workspace import WorkspaceGuard


@pytest.fixture(autouse=True)
def _reset_grep_config() -> None:
    grep_module.configure_grep_search(None)
    yield
    grep_module.configure_grep_search(None)


@pytest.mark.parametrize(
    "line",
    [
        "def run_turn():",
        "    async def run_turn(self):",
        "class run_turn:",
        "export default async function run_turn() {",
        "export const run_turn = async () => {",
        "pub(crate) fn run_turn() {}",
        "func (r *Runner) run_turn() {}",
        "type run_turn struct {",
        "run_turn = 1",
        "run_turn: int = 1",
        "  run_turn() {",
        "  static run_turn = () => 1;",
        "  run_turn: function () {",
        "  public static void run_turn(int a) {",
        "#define run_turn 1",
    ],
)
def test_definition_pattern_matches_a_line_that_defines_the_name(line: str) -> None:
    assert re.search(definition_pattern("run_turn"), line)


@pytest.mark.parametrize(
    "line",
    [
        "import run_turn",
        "    return run_turn()",
        "x = run_turn == 2",
        "run_turn == 2",
        "    run_turn = 1",
        "if (run_turn) { run_turn(); }",
        "await this.run_turn(1);",
        "def run_turn_later():",
        "# def run_turn():",
    ],
)
def test_definition_pattern_skips_a_line_that_only_uses_the_name(line: str) -> None:
    assert not re.search(definition_pattern("run_turn"), line)


def test_definition_pattern_keeps_an_alternation_inside_the_name() -> None:
    pattern = definition_pattern("alpha|beta")

    assert re.search(pattern, "def beta():")
    assert not re.search(pattern, "call(beta)")


@pytest.mark.parametrize(
    ("path", "tier"),
    [
        ("src/run.py", TIER_SOURCE),
        ("latest/contest.py", TIER_SOURCE),
        ("tests/helpers.py", TIER_TEST),
        ("pkg/__tests__/run.js", TIER_TEST),
        ("src/test_run.py", TIER_TEST),
        ("src/conftest.py", TIER_TEST),
        ("src/run.test.ts", TIER_TEST),
        ("src/run_test.go", TIER_TEST),
        ("SRC/Run.Spec.TS", TIER_TEST),
        ("dist/run.js", TIER_GENERATED),
        ("web/app.min.js", TIER_GENERATED),
        ("package-lock.json", TIER_GENERATED),
        ("Cargo.lock", TIER_GENERATED),
        ("tests/__snapshots__/run.snap", TIER_GENERATED),
    ],
)
def test_candidate_tier_reads_the_path_below_the_search_root(path: str, tier: int) -> None:
    assert candidate_tier(path) == tier


def _write_definitions_corpus(root: Path) -> None:
    (root / "a.py").write_text(
        "import run_turn\nRUN_TURN = 1\n\n\nclass Runner:\n"
        "    async def run_turn(self):\n        return run_turn()\n\n\n"
        "def run_turn():\n    pass\nx = run_turn == 2\n",
        encoding="utf-8",
    )
    (root / "b.js").write_text(
        "export function runTurn() {}\nconst runTurn2 = async () => runTurn();\n"
        "class A {\n  runTurn() {\n    return runTurn();\n  }\n}\nif (runTurn) { runTurn(); }\n",
        encoding="utf-8",
    )
    (root / "notes.md").write_text("call run_turn to start\n", encoding="utf-8")


def test_definitions_search_returns_only_the_lines_that_define_the_name(tmp_path: Path) -> None:
    _write_definitions_corpus(tmp_path)

    result = grep_module.grep_search_tool(
        {"pattern": "run_turn", "definitions": True}, WorkspaceGuard(str(tmp_path))
    )

    assert result.output == (
        "path: . (workspace-relative)\n\n"
        "Found 2 matches in 1 files for pattern 'run_turn':\n"
        "a.py\n6:    async def run_turn(self):\n10:def run_turn():"
    )
    assert result.metadata["definitions"] is True


def test_definitions_search_honours_ignore_case_and_a_name_pattern(tmp_path: Path) -> None:
    _write_definitions_corpus(tmp_path)

    result = grep_module.grep_search_tool(
        {"pattern": "run_?turn2?", "definitions": True, "ignore_case": True},
        WorkspaceGuard(str(tmp_path)),
    )

    assert "a.py\n2:RUN_TURN = 1\n6:    async def run_turn(self):\n10:def run_turn():" in result.output
    assert (
        "b.js\n1:export function runTurn() {}\n2:const runTurn2 = async () => runTurn();\n"
        "4:  runTurn() {"
    ) in result.output
    assert result.metadata["total_match_count"] == 6


def test_definitions_search_with_no_definition_says_to_search_for_uses(tmp_path: Path) -> None:
    _write_definitions_corpus(tmp_path)

    result = grep_module.grep_search_tool(
        {"pattern": "notes", "definitions": True}, WorkspaceGuard(str(tmp_path))
    )

    assert result.metadata["total_match_count"] == 0
    assert "No matches found for pattern 'notes'." in result.output
    assert grep_module.NO_DEFINITION_NOTE in result.output


def test_definitions_search_works_with_grouped_output_off(tmp_path: Path) -> None:
    _write_definitions_corpus(tmp_path)
    grep_module.configure_grep_search({"feature_flags": {"grep_grouped_output": False}})

    result = grep_module.grep_search_tool(
        {"pattern": "run_turn", "definitions": True}, WorkspaceGuard(str(tmp_path))
    )

    assert result.output.endswith(
        "a.py:6:    async def run_turn(self):\na.py:10:def run_turn():"
    )


def test_a_plain_search_is_unchanged_when_definitions_is_not_true(tmp_path: Path) -> None:
    _write_definitions_corpus(tmp_path)
    guard = WorkspaceGuard(str(tmp_path))

    plain = grep_module.grep_search_tool({"pattern": "run_turn"}, guard)
    false = grep_module.grep_search_tool({"pattern": "run_turn", "definitions": False}, guard)
    text = grep_module.grep_search_tool({"pattern": "run_turn", "definitions": "true"}, guard)

    assert plain.metadata["total_match_count"] == 6
    assert false.output == plain.output == text.output
    assert "definitions" not in plain.metadata


def test_definitions_search_refuses_an_unsafe_name_pattern(tmp_path: Path) -> None:
    with pytest.raises(ToolExecutionFailure) as error:
        grep_module.grep_search_tool(
            {"pattern": "(a+)+b", "definitions": True}, WorkspaceGuard(str(tmp_path))
        )

    assert error.value.code == CMP_TOOL_INVALID_PATH


def test_the_manifest_schema_takes_definitions_as_a_boolean_only() -> None:
    schema = next(
        descriptor for descriptor in manifest_descriptors() if descriptor.name == "grep_search"
    ).input_schema

    accepted = validate_tool_arguments(
        tool_name="grep_search",
        arguments={"pattern": "run_turn", "definitions": True},
        input_schema=schema,
    )
    assert accepted["definitions"] is True
    with pytest.raises(ToolExecutionFailure):
        validate_tool_arguments(
            tool_name="grep_search",
            arguments={"pattern": "run_turn", "definitions": "yes"},
            input_schema=schema,
        )


@pytest.mark.parametrize("name", [r".*", r"\w*", r"run.turn", r"\s+run", r"(a)\1", "(?i)run", "run|", "a b"])
def test_definitions_search_with_a_pattern_that_is_not_a_name_searches_plainly(
    tmp_path: Path, name: str
) -> None:
    # A name that can match whitespace or nothing would backtrack on a long indented
    # line once wrapped, so it is never wrapped; refusing it would cost the model a step.
    _write_definitions_corpus(tmp_path)
    guard = WorkspaceGuard(str(tmp_path))

    result = grep_module.grep_search_tool({"pattern": name, "definitions": True}, guard)
    plain = grep_module.grep_search_tool({"pattern": name}, guard)

    assert definition_name(name) is None
    assert result.output == plain.output + "\n" + grep_module.DEFINITIONS_IGNORED_NOTE
    assert "definitions" not in result.metadata


@pytest.mark.parametrize(
    ("pattern", "name"),
    [
        ("class Runner", "Runner"),
        ("^class Runner:", "Runner"),
        (r"def run_turn\(", "run_turn"),
        (r"async\s+def\s+run_turn", "run_turn"),
        ("export function runTurn(", "runTurn"),
        (r"run_\w+", r"run_\w+"),
    ],
)
def test_definition_name_reads_the_name_out_of_a_keyword_pattern(pattern: str, name: str) -> None:
    assert definition_name(pattern) == name


def test_definitions_search_takes_a_keyword_and_name_as_the_name(tmp_path: Path) -> None:
    _write_definitions_corpus(tmp_path)

    result = grep_module.grep_search_tool(
        {"pattern": "class Runner", "definitions": True}, WorkspaceGuard(str(tmp_path))
    )

    assert result.output.endswith("for pattern 'class Runner':\na.py\n5:class Runner:")
    assert result.metadata["definitions"] is True


@pytest.mark.parametrize("name", ["run_turn", r"run_\w+", r"[A-Z]\w+Error", "alpha|beta", "run_?turn2?"])
def test_definitions_search_takes_a_name_with_simple_wildcards(name: str) -> None:
    assert is_definition_name(name)


def test_a_definitions_search_sends_the_name_prefilter_with_grouped_output_off(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _write_definitions_corpus(tmp_path)
    grep_module.configure_grep_search({"feature_flags": {"grep_grouped_output": False}})
    sent: list[object] = []
    real = grep_module._scan_text_batches

    def spy(*args: object, **kwargs: object) -> object:
        sent.append(kwargs.get("grouped"))
        return real(*args, **kwargs)

    monkeypatch.setattr(grep_module, "_scan_text_batches", spy)
    grep_module.grep_search_tool(
        {"pattern": "run_turn", "definitions": True}, WorkspaceGuard(str(tmp_path))
    )
    grep_module.grep_search_tool({"pattern": "run_turn"}, WorkspaceGuard(str(tmp_path)))

    assert sent[0].request_fields() == {"prefilter_pattern": "run_turn"}
    assert sent[-1] is None
