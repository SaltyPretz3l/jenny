from sidecar.ai.routing import tool_call_canonicalization
from sidecar.ai.routing.tool_call_canonicalization import (
    WEB_SEARCH_QUERY_FROM_PROMPT,
    canonicalize_tool_call_arguments,
    canonicalize_tool_calls,
    repair_web_search_query_arguments,
    restore_offered_tool_names,
)
from sidecar.ai.tools.models import GenerationResult, ToolCallRequest, provider_tool_name


def test_tool_name_alias_uses_canonical_id_for_idless_call() -> None:
    canonical_calls, aliases, _coalesced = canonicalize_tool_calls(
        (
            ToolCallRequest(
                tool_id="list_files",
                arguments={"path": "."},
                call_id="",
            ),
        )
    )

    tool_name_alias = next(alias for alias in aliases if alias.get("from") == "list_files")
    assert canonical_calls[0].call_id == "call_1"
    assert tool_name_alias["call_id"] == canonical_calls[0].call_id


def test_canonicalization_strips_forged_plan_artifact_capability() -> None:
    canonical_calls, _aliases, _coalesced = canonicalize_tool_calls(
        (
            ToolCallRequest(
                tool_id="create_artifact",
                arguments={
                    "artifact_kind": "script",
                    "_jenny_plan_artifact_write": True,
                },
                call_id="forged-capability",
            ),
        )
    )

    assert "_jenny_plan_artifact_write" not in canonical_calls[0].arguments


def test_argument_canonicalization_keeps_the_stripped_capability_out() -> None:
    canonical_calls, _aliases, _coalesced = canonicalize_tool_calls(
        (
            ToolCallRequest(
                tool_id="write_file",
                arguments={"file_path": "a.txt", "_jenny_plan_artifact_write": True},
                call_id="forged",
            ),
        )
    )

    (call,), _argument_aliases, conflicts = canonicalize_tool_call_arguments(canonical_calls)

    assert conflicts == ()
    assert "_jenny_plan_artifact_write" not in call.arguments
    assert call.arguments["path"] == "a.txt"


def test_empty_web_search_query_takes_the_prompt_first_line_capped_and_tagged() -> None:
    prompt = "  \n" + "q" * 300 + "\nSecond line with details."
    empty = ToolCallRequest(tool_id="web_search", arguments={}, call_id="call_search")
    filled = ToolCallRequest(
        tool_id="web_search", arguments={"query": "kept"}, call_id="call_kept"
    )

    (repaired, kept), repairs = repair_web_search_query_arguments(
        (empty, filled), latest_user_content=prompt
    )

    assert repaired.arguments == {"query": "q" * 200}
    assert repaired.argument_repairs == (WEB_SEARCH_QUERY_FROM_PROMPT,)
    assert kept is filled
    assert repairs == [{"call_id": "call_search", "tool": "web_search", "field": "query"}]


def test_blank_prompt_leaves_web_search_untouched() -> None:
    call = ToolCallRequest(tool_id="web_search", arguments={}, call_id="call_search")

    assert repair_web_search_query_arguments((call,), latest_user_content=" \n ") == (
        (call,),
        [],
    )


def test_public_names_are_exported() -> None:
    exported = set(tool_call_canonicalization.__all__)

    assert {"canonical_model_tool_id", "canonicalize_generation_result"} <= exported
    assert all(hasattr(tool_call_canonicalization, name) for name in exported)


def _git_command_after_canonicalization(command: str, root, **arguments) -> str:
    call = ToolCallRequest(tool_id="run_command", arguments={"command": command, **arguments})
    (canonical,), _aliases, conflicts = canonicalize_tool_call_arguments(
        (call,), workspace_root=root
    )
    assert conflicts == ()
    return canonical.arguments["command"]


def test_git_operand_is_pinned_only_when_it_exists_under_the_workspace(tmp_path) -> None:
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "a.py").write_text("x", encoding="utf-8")

    assert _git_command_after_canonicalization("git diff src/a.py", tmp_path) == (
        "git diff -- src/a.py"
    )
    # JB-253: a ref-looking token with no file on disk stays exactly as written.
    assert _git_command_after_canonicalization("git diff release/v1.2", tmp_path) == (
        "git diff release/v1.2"
    )
    assert _git_command_after_canonicalization("git diff src/a.py", None) == "git diff src/a.py"


def test_git_operand_that_is_also_a_ref_is_left_for_git_to_disambiguate(tmp_path) -> None:
    (tmp_path / "release").mkdir()
    (tmp_path / "release" / "v1.2").write_text("x", encoding="utf-8")
    (tmp_path / "notes.txt").write_text("x", encoding="utf-8")
    heads = tmp_path / ".git" / "refs" / "heads"
    (heads / "release").mkdir(parents=True)
    (heads / "release" / "v1.2").write_text("0" * 40, encoding="utf-8")
    (tmp_path / ".git" / "packed-refs").write_text(
        "# pack-refs\n" + "1" * 40 + " refs/tags/notes.txt\n", encoding="utf-8"
    )

    assert _git_command_after_canonicalization("git diff release/v1.2", tmp_path) == (
        "git diff release/v1.2"
    )
    assert _git_command_after_canonicalization("git diff notes.txt", tmp_path) == (
        "git diff notes.txt"
    )


def test_git_operand_pin_follows_cwd_and_never_leaves_the_workspace(tmp_path) -> None:
    root = tmp_path / "ws"
    (root / "pkg").mkdir(parents=True)
    (root / "pkg" / "m.py").write_text("x", encoding="utf-8")
    (tmp_path / "outside.md").write_text("x", encoding="utf-8")

    assert _git_command_after_canonicalization(
        "git diff m.py", root, cwd="pkg"
    ) == "git diff -- m.py"
    assert _git_command_after_canonicalization(
        "git diff outside.md", root, cwd=".."
    ) == "git diff outside.md"
    assert _git_command_after_canonicalization(
        "git diff m.py", root, cwd="missing"
    ) == "git diff m.py"


def test_batch_pins_only_inside_the_current_request_root(tmp_path) -> None:
    from dataclasses import dataclass
    from types import SimpleNamespace

    from sidecar.ai.routing.tool_loop_recovery import canonicalize_tool_call_batch

    @dataclass
    class Batch:
        tool_calls: tuple[ToolCallRequest, ...]

    (tmp_path / "README.md").touch()
    context = SimpleNamespace(root_path=tmp_path)
    loop = SimpleNamespace(
        runtime=SimpleNamespace(), request_context=SimpleNamespace(execution_context=context),
        latest_user_content="", request_id="req", session_id="session",
        kernel=SimpleNamespace(_config=SimpleNamespace(tools_workspace_root=tmp_path)),
    )
    batch = Batch((ToolCallRequest(tool_id="run_command", arguments={"command": "git diff README.md"}),))
    result, _ = canonicalize_tool_call_batch(loop, batch, last_error_output=None)
    assert result.tool_calls[0].arguments["command"] == "git diff -- README.md"
    context.root_path = None
    result, _ = canonicalize_tool_call_batch(loop, batch, last_error_output=None)
    assert result.tool_calls[0].arguments["command"] == "git diff README.md"


def test_an_overlong_tool_name_is_shortened_on_the_wire_and_restored_before_any_gate() -> None:
    from sidecar.ai.engines import api_provider_anthropic_wire, chatgpt_subscription_request
    from sidecar.runtime import vllm_engine_support

    name = "mcp__a_connected_server_with_a_long_name__" + "x" * 60
    sibling = name + "_other"
    tools = [{"name": name, "parameters": {}}, {"name": sibling, "parameters": {}}, {"name": "read_file"}]
    offered = [
        [tool["name"] for tool in api_provider_anthropic_wire.build_tools(tools)],
        [tool["name"] for tool in chatgpt_subscription_request.build_function_tools(tools)],
        [tool["function"]["name"] for tool in vllm_engine_support._build_tools_payload(tools)],
    ]
    history = [{"name": name, "call_id": "c1", "arguments": {}}]
    (replayed,) = vllm_engine_support._build_openai_compatible_tool_calls(history)
    (item,) = chatgpt_subscription_request._function_call_items(history)

    short = offered[0][0]
    assert offered[0] == offered[1] == offered[2]
    assert all(len(sent) <= 64 for sent in offered[0]) and len(set(offered[0])) == 3
    assert offered[0][2] == "read_file"
    assert replayed["function"]["name"] == item["name"] == short
    assert api_provider_anthropic_wire._call_fields(history[0]) == (short, "c1", {})

    calls = (ToolCallRequest(tool_id=short, arguments={}), ToolCallRequest(tool_id="read_file", arguments={}))
    assert [call.tool_id for call in restore_offered_tool_names(calls, tools)] == [name, "read_file"]
    assert restore_offered_tool_names(calls, tools[2:]) == calls


def test_a_batch_reaches_the_gates_under_the_full_tool_name() -> None:
    from types import SimpleNamespace

    from sidecar.ai.routing.tool_loop_recovery import canonicalize_tool_call_batch

    name = "mcp__a_connected_server_with_a_long_name__" + "x" * 60
    loop = SimpleNamespace(
        runtime=SimpleNamespace(), latest_user_content="", request_id="req", session_id="session",
        tool_payload=[{"name": name}],
    )
    call = ToolCallRequest(tool_id=provider_tool_name(name), arguments={}, call_id="c1")

    result, blocked = canonicalize_tool_call_batch(
        loop, GenerationResult(content="", tool_calls=(call,)), last_error_output=None
    )

    assert blocked is False
    assert [call.tool_id for call in result.tool_calls] == [name]
