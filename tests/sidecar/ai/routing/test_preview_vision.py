from __future__ import annotations

import base64
import inspect
import json
import logging
import subprocess
from dataclasses import asdict, replace
from pathlib import Path
from types import SimpleNamespace

import pytest

from sidecar.ai.config import RuntimeConfig
from sidecar.ai.engines.ollama import OllamaEngine
from sidecar.ai.engines.vision_input import VisionImage
from sidecar.ai.mcp.models import MCPToolDescriptor, MCPToolResult
from sidecar.ai.routing import generation_runtime, tool_loop, tool_resolution
from sidecar.ai.routing.engine_messages import engine_messages
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.routing.preview_vision import (
    MAX_TURN_VISION_IMAGES,
    PREVIEW_IMAGE_TOKEN_DEFAULT,
    PREVIEW_IMAGE_TOKEN_FLOOR,
    PREVIEW_IMAGE_TOKEN_SHARE,
    admit_preview,
    prepare_preview_messages,
    preview_image_token_budget,
    preview_token_cost,
    prune_previews,
    trim_preview_images,
)
from sidecar.ai.routing.tool_execution import execute_tool
from sidecar.ai.routing.tool_execution_results import tool_result_message
from sidecar.ai.tools.models import GenerationResult, ToolCallRequest
from sidecar.ai.tools.preview_image import native_preview_image
from sidecar.runtime.chat_models import ChatRequestContext
from sidecar.runtime.electron_tool_bridge import (
    ElectronToolBridgeRequest,
    _normalize_result_payload,
    execute_electron_tool,
)
from sidecar.runtime.vllm_engine_support import _build_messages as openai_messages

PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8AAQv8BD/kD/YURmXYAAAAASUVORK5CYII="
PNG = base64.b64decode(PNG_BASE64)
DESCRIPTOR = MCPToolDescriptor(
    name="preview_test",
    description="",
    input_schema={},
    side_effecting=False,
    source_kind="builtin",
    server_name="electron_tool_bridge",
)


def wire(key="capture_1"):
    return {
        "call_id": key,
        "mime_type": "image/png",
        "width": 2,
        "height": 1,
        "data_base64": PNG_BASE64,
        "byte_length": len(PNG),
    }


def call(key="capture_1"):
    return ToolCallRequest(
        tool_id="preview_test", arguments={"path": "index.html", "screenshot": True}, call_id=key
    )


class Engine:
    capabilities = {"vision": True}
    supports_tool_calling = True

    def __init__(self):
        self.requests = []

    def get_model_max_output_tokens(self):
        return 512

    def generate_with_tools(self, **kwargs):
        self.requests.append(kwargs)
        return GenerationResult(content="Captured red and blue pixels", finish_reason="stop")

    def stream_with_tools(self, **kwargs):
        return self.generate_with_tools(**kwargs)
        yield  # pragma: no cover - generator returning one terminal result


class Client:
    available_tools = []

    def tool_descriptor(self, _name):
        return None


def kernel(root=""):
    return SimpleNamespace(
        _engine=Engine(),
        _active_cancel_handle=None,
        _mcp_client=Client(),
        _config=RuntimeConfig(
            electron_tool_bridge_enabled=True,
            tools_preview_test_enabled=True,
            tools_workspace_root=str(root),
            mode="assist",
            max_tokens=128,
            context_length=8192,
        ),
        _engine_messages=engine_messages,
        _system_prompt_for_engine=str,
        _cache_usage_tokens=lambda raw, *keys: raw.get(keys[0], raw.get(keys[1], 0)),
    )


def rows(*keys):
    return [
        {"role": "user", "content": "Review the preview."},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [{"id": key, "name": "preview_test", "arguments": {}} for key in keys],
        },
        *(
            {"role": "tool", "name": "preview_test", "tool_call_id": key, "content": "Loaded"}
            for key in keys
        ),
    ]


def admit(runtime, key="capture_1", engine=None, descriptor=DESCRIPTOR):
    return admit_preview(
        runtime,
        engine or Engine(),
        call(key),
        MCPToolResult("preview_test", "Loaded", True, preview_image=wire(key)),
        descriptor,
    )


@pytest.fixture(scope="module")
def captured(tmp_path_factory):
    root = tmp_path_factory.mktemp("preview-capture")
    (root / "index.html").write_text('<button id="inspect">Inspect</button>', encoding="utf8")
    repo = Path(__file__).resolve().parents[4]
    result = subprocess.run(
        ["node", str(repo / "tests/helpers/preview-capture-fixture.js"), str(root)],
        cwd=repo,
        capture_output=True,
        text=True,
        check=True,
        timeout=30,
    )
    return root, json.loads(result.stdout)["result"]


@pytest.mark.parametrize("streaming", [False, True])
def test_native_capture_executor_bridge_admission_and_next_generation(captured, streaming, caplog):
    root, payload = captured
    harness = kernel(root)
    context = ChatRequestContext(
        request_id="preview",
        trace_id="preview",
        session_id="visual_review",
        mode="assist",
        approvals_pre_granted=True,
        workspace_root_present=True,
    )
    contract = tool_resolution.assemble_tool_contract(harness, request_context=context)
    sent = []
    runtime = LoopRuntime(
        request_id="preview",
        session_id="visual_review",
        streaming=streaming,
        request_context=context,
        electron_tool_writer=sent.append,
        electron_tool_reader_factory=lambda expected_id, **_: (
            lambda timeout: {
                "jsonrpc": "2.0",
                "id": expected_id,
                "result": payload,
            }
        ),
    )
    outcome = execute_tool(
        harness,
        call(),
        request_id="preview",
        session_id="visual_review",
        read_snapshot_cache={},
        tool_contract=contract,
        runtime=runtime,
    )
    assert outcome.success
    assert outcome.metadata["model_delivery_status"] == "queued"
    assert runtime.preview_images["capture_1"].image.data == PNG
    messages = rows("capture_1")
    messages[-1] = tool_result_message(call(), outcome)
    generation_runtime.generate_step(
        harness,
        latest_user_content="Review the preview.",
        working_messages=messages,
        reasoning_effort=None,
        prompt_cache_enabled=False,
        source_key="main",
        system_prompt="sys",
        tool_schemas=[],
        cache_break_detector=None,
        runtime=runtime,
    )
    delivered = harness._engine.requests[-1]["messages"]
    assert [row["role"] for row in delivered] == ["user", "assistant", "tool", "user"]
    assert delivered[-1]["images"][0].data == PNG
    assert OllamaEngine._build_messages("", "", delivered)[-1]["images"] == [PNG_BASE64]
    compatible = openai_messages(prompt="", system="", messages=delivered)
    assert (
        compatible[-1]["content"][0]["image_url"]["url"] == "data:image/png;base64," + PNG_BASE64
    )
    assert "capture_1" in delivered[-1]["content"]
    assert PNG_BASE64 not in json.dumps(asdict(outcome))
    assert PNG_BASE64 not in json.dumps(messages)
    assert PNG_BASE64 not in caplog.text


def test_batch_observations_follow_all_tool_results():
    runtime = LoopRuntime()
    assert admit(runtime, "a")[0] == "queued"
    assert admit(runtime, "b")[0] == "queued"
    messages, _ = prepare_preview_messages(
        kernel(), runtime, rows("a", "b"), system="", tools=[], max_tokens=128
    )
    assert [row["role"] for row in messages] == [
        "user",
        "assistant",
        "tool",
        "tool",
        "user",
        "user",
    ]
    assert "a" in messages[-2]["content"] and "b" in messages[-1]["content"]
    # Rendered as a user turn by local templates, so it must not read as the user speaking.
    assert all("not a message from the user" in row["content"] for row in messages[-2:])


def test_incomplete_tool_group_never_inserts_or_marks_unseen_pixels():
    runtime = LoopRuntime()
    admit(runtime, "a")
    messages, _ = prepare_preview_messages(
        kernel(),
        runtime,
        rows("a", "b")[:-1],
        system="",
        tools=[],
        max_tokens=128,
    )
    assert not any(row.get("images") for row in messages)
    assert runtime.preview_images["a"].supplied is False


def test_1000_reviews_stay_within_turn_image_cap_and_preserve_user_images():
    user = VisionImage("image/png", 2, 1, 1, PNG)
    runtime = LoopRuntime(request_context=SimpleNamespace(vision_images=(user,)))
    messages = []
    for number in range(1000):
        key = f"capture_{number}"
        assert admit(runtime, key)[0] == "queued"
        messages.extend(rows(key)[1:])
        for entry in runtime.preview_images.values():
            entry.supplied = True
        assert len(runtime.preview_images) <= MAX_TURN_VISION_IMAGES - 1
    assert "capture_999" in runtime.preview_images
    assert runtime.request_context.vision_images == (user,)
    assert preview_token_cost(runtime) > 0
    prune_previews(runtime, [])
    assert not runtime.preview_images
    assert not LoopRuntime().preview_images


def test_image_and_context_budgets_and_nonvision_refuse_honestly():
    runtime = LoopRuntime()
    unseen_keys = [f"u{index}" for index in range(MAX_TURN_VISION_IMAGES)]
    for key in unseen_keys:
        assert admit(runtime, key)[0] == "queued"
    assert admit(runtime, "overflow_unseen")[0] == "budget_exceeded"
    no_vision = SimpleNamespace(capabilities={"vision": False})
    assert admit(LoopRuntime(), engine=no_vision)[0] == "unsupported"
    harness = kernel()
    harness._config = replace(harness._config, context_length=300)
    output, _ = prepare_preview_messages(
        harness, runtime, rows(*unseen_keys), system="", tools=[], max_tokens=128
    )
    assert not any(row.get("images") for row in output)
    assert not runtime.preview_images
    assert "No screenshot pixels" in output[-1]["content"]
    full = VisionImage("image/png", 2, 1, 1, b"x" * 20_000_000)
    assert (
        admit(LoopRuntime(request_context=SimpleNamespace(vision_images=(full,))))[0]
        == "budget_exceeded"
    )


def test_six_to_sixteen_supplied_screenshots_stay_append_only_with_zero_evictions():
    runtime = LoopRuntime(request_id="req-append", session_id="sess-append")
    harness = kernel()
    harness._config = replace(harness._config, context_length=128_000)
    history = [{"role": "user", "content": "Inspect every tab."}]
    previous_output = None
    for index in range(1, MAX_TURN_VISION_IMAGES + 1):
        key = f"shot_{index}"
        assert admit(runtime, key)[0] == "queued"
        history.extend(rows(key)[1:])
        output, _ = prepare_preview_messages(
            harness, runtime, history, system="", tools=[], max_tokens=128
        )
        assert len(runtime.preview_images) == index
        assert not any(
            "No screenshot pixels accompany this result" in str(row.get("content", ""))
            for row in output
            if row.get("role") == "tool"
        )
        if previous_output is not None:
            assert output[: len(previous_output)] == previous_output
        previous_output = output


def test_batch_eviction_at_turn_cap_keeps_newest_supplied_then_appends_cleanly(
    caplog: pytest.LogCaptureFixture,
):
    runtime = LoopRuntime(request_id="req-batch", session_id="sess-batch")
    for index in range(1, MAX_TURN_VISION_IMAGES + 1):
        key = f"shot_{index}"
        assert admit(runtime, key)[0] == "queued"
        runtime.preview_images[key].supplied = True

    with caplog.at_level(logging.INFO):
        assert admit(runtime, f"shot_{MAX_TURN_VISION_IMAGES + 1}")[0] == "queued"

    assert list(runtime.preview_images) == [
        f"shot_{MAX_TURN_VISION_IMAGES}",
        f"shot_{MAX_TURN_VISION_IMAGES + 1}",
    ]
    evict_records = [
        rec for rec in caplog.records if getattr(rec, "event", None) == "ai.router.preview_images_evicted"
    ]
    assert len(evict_records) == 1
    assert evict_records[0].data == {
        "reason": "capacity",
        "evicted_count": MAX_TURN_VISION_IMAGES - 1,
        "kept_count": 2,
    }
    runtime.preview_images[f"shot_{MAX_TURN_VISION_IMAGES + 1}"].supplied = True

    # Next 14 screenshots fit without any further eviction (pure appends).
    caplog.clear()
    with caplog.at_level(logging.INFO):
        for offset in range(2, MAX_TURN_VISION_IMAGES):
            key = f"shot_{MAX_TURN_VISION_IMAGES + offset}"
            assert admit(runtime, key)[0] == "queued"
            runtime.preview_images[key].supplied = True
    assert len(runtime.preview_images) == MAX_TURN_VISION_IMAGES
    assert not [
        rec for rec in caplog.records if getattr(rec, "event", None) == "ai.router.preview_images_evicted"
    ]


def test_impossible_fit_refuses_without_wiping_existing_supplied_previews():
    near_full = VisionImage("image/png", 2, 1, 1, b"x" * (20_000_000 - len(PNG) - 5))
    runtime = LoopRuntime(request_context=SimpleNamespace(vision_images=(near_full,)))
    assert admit(runtime, "kept")[0] == "queued"
    runtime.preview_images["kept"].supplied = True

    # A second image larger than the remaining byte headroom (even after dropping "kept")
    # must fail closed without evicting the already-supplied preview.
    large_png = SHAPES  # larger than PNG (len(PNG) + 5 bytes headroom)
    result = MCPToolResult(
        "preview_test",
        "ok",
        True,
        preview_image={
            "call_id": "too_big",
            "mime_type": "image/png",
            "width": 64,
            "height": 32,
            "data_base64": base64.b64encode(large_png).decode("ascii"),
            "byte_length": len(large_png),
        },
    )
    assert admit_preview(runtime, Engine(), call("too_big"), result, DESCRIPTOR)[0] == "budget_exceeded"
    assert list(runtime.preview_images) == ["kept"]


def test_prepare_preview_messages_batch_drops_supplied_on_window_overflow_preserving_unseen(
    caplog: pytest.LogCaptureFixture,
):
    runtime = LoopRuntime(request_id="req-win", session_id="sess-win")
    history = [{"role": "user", "content": "Review."}]
    for key in ("s1", "s2", "s3", "s4"):
        assert admit(runtime, key)[0] == "queued"
        runtime.preview_images[key].supplied = True
        history.extend(rows(key)[1:])
    assert admit(runtime, "fresh")[0] == "queued"
    history.extend(rows("fresh")[1:])

    # Each 2x1 PNG adds 255 vision tokens (85 + 170*1); 5 images = 1275 + text/overhead > 1200,
    # while dropping all 4 supplied leaves 1 unseen image (~255 + overhead <= 1200).
    harness = kernel()
    harness._config = replace(harness._config, context_length=1200)
    with caplog.at_level(logging.INFO):
        output, _ = prepare_preview_messages(
            harness, runtime, history, system="", tools=[], max_tokens=128
        )

    assert list(runtime.preview_images) == ["fresh"]
    assert runtime.preview_images["fresh"].supplied is True
    delivered_images = [img for row in output for img in row.get("images", [])]
    assert len(delivered_images) == 1
    evict_records = [
        rec for rec in caplog.records if getattr(rec, "event", None) == "ai.router.preview_images_evicted"
    ]
    assert len(evict_records) == 1
    assert evict_records[0].data == {
        "reason": "context_window",
        "evicted_count": 4,
        "kept_count": 1,
    }


def test_trim_preview_images_respects_budget_share_keeps_newest_and_spares_unseen():
    assert preview_image_token_budget(None, 0) == PREVIEW_IMAGE_TOKEN_DEFAULT
    tiny = SimpleNamespace(auto_compact_threshold=lambda _n: 8_000)
    assert preview_image_token_budget(tiny, 0) == PREVIEW_IMAGE_TOKEN_FLOOR
    large = SimpleNamespace(auto_compact_threshold=lambda _n: 100_000)
    assert preview_image_token_budget(large, 0) == int(100_000 * PREVIEW_IMAGE_TOKEN_SHARE)

    runtime = LoopRuntime(request_id="req-trim", session_id="sess-trim")
    history = [{"role": "user", "content": "Look."}]
    for key in ("s1", "s2", "s3", "s4"):
        assert admit(runtime, key)[0] == "queued"
        runtime.preview_images[key].supplied = True
        history.extend(rows(key)[1:])
    assert admit(runtime, "u5")[0] == "queued"
    history.extend(rows("u5")[1:])
    # Each 2x1 PNG costs 255 tokens -> 5 images = 1,275 tokens.
    assert trim_preview_images(runtime, history, token_budget=1_275) == 0
    assert list(runtime.preview_images) == ["s1", "s2", "s3", "s4", "u5"]

    # Budget 600 fits newest supplied (s4, 255) + unseen (u5, 255) = 510 <= 600 -> drops s1..s3.
    assert trim_preview_images(runtime, history, token_budget=600) == 3
    assert list(runtime.preview_images) == ["s4", "u5"]

    # Budget 300 fits only unseen (u5, 255) -> drops remaining supplied s4, spares unseen u5.
    assert trim_preview_images(runtime, history, token_budget=300) == 1
    assert list(runtime.preview_images) == ["u5"]

    # Budget 0 still never drops unseen captures.
    assert trim_preview_images(runtime, history, token_budget=0) == 0
    assert list(runtime.preview_images) == ["u5"]


CURRENT_TURN_NOTE = "No screenshot pixels accompany this result in the current model request."
EARLIER_TURN_NOTE = "This result is from an earlier request."


def two_turn_history():
    return [
        {"role": "user", "content": "Review the preview."},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [{"id": "old", "name": "preview_test", "arguments": {}}],
        },
        {"role": "tool", "name": "preview_test", "tool_call_id": "old", "content": "Loaded old"},
        {"role": "assistant", "content": "Looks fine."},
        {"role": "user", "content": "Now check the other page."},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [{"id": "new", "name": "preview_test", "arguments": {}}],
        },
        {"role": "tool", "name": "preview_test", "tool_call_id": "new", "content": "Loaded new"},
    ]


PROMPT = "Now check the other page."


def prepare(messages, *, anchor_text=PROMPT, runtime=None):
    return prepare_preview_messages(
        kernel(), runtime or LoopRuntime(), messages,
        system="", tools=[], max_tokens=128, anchor_text=anchor_text,
    )[0]


def test_prior_turn_preview_row_is_marked_earlier_not_never_seen():
    output = prepare(two_turn_history())
    old, new = output[2]["content"], output[6]["content"]
    assert old.startswith("Loaded old") and EARLIER_TURN_NOTE in old
    assert "not resent now" in old and "whether it was viewed then is not recorded" in old
    assert CURRENT_TURN_NOTE not in old
    assert new == "Loaded new\n" + CURRENT_TURN_NOTE


def test_tool_loop_nudge_rows_never_date_a_current_turn_result():
    # Tool-loop nudges (recovery, verification feedback, demoted system rows)
    # are user rows after the prompt; only the prompt itself may anchor.
    history = [
        *two_turn_history(),
        {"role": "user", "content": "You have not finished the verification yet."},
    ]
    output = prepare(history)
    assert EARLIER_TURN_NOTE in output[2]["content"]
    assert output[6]["content"] == "Loaded new\n" + CURRENT_TURN_NOTE


def test_without_the_prompt_no_row_is_dated():
    history = [
        *two_turn_history(),
        {"role": "user", "content": "You have not finished the verification yet."},
    ]
    for anchor_text in ("", "   ", "not in history"):
        output = prepare(history, anchor_text=anchor_text)
        assert all(
            row["content"].endswith(CURRENT_TURN_NOTE) for row in output if row["role"] == "tool"
        ), anchor_text
    no_user = [row for row in two_turn_history() if row["role"] != "user"]
    assert all(
        row["content"].endswith(CURRENT_TURN_NOTE)
        for row in prepare(no_user)
        if row["role"] == "tool"
    )


def test_prior_turn_note_is_deterministic_and_the_cached_current_image_still_attaches():
    runtime = LoopRuntime()
    assert admit(runtime, "new")[0] == "queued"
    first = prepare(two_turn_history(), runtime=runtime)
    second = prepare(two_turn_history(), runtime=runtime)
    assert EARLIER_TURN_NOTE in first[2]["content"]
    assert first[2] == second[2]
    assert first[-1]["images"][0].data == PNG
    assert first[6]["content"] == "Loaded new"


@pytest.mark.parametrize(
    "descriptor",
    [
        replace(DESCRIPTOR, source_kind="mcp"),
        replace(DESCRIPTOR, source_kind="synthetic"),
        replace(DESCRIPTOR, server_name="external"),
        None,
    ],
)
def test_untrusted_origins_never_admitted(descriptor):
    runtime = LoopRuntime()
    assert admit(runtime, descriptor=descriptor) == ("", "")
    assert not runtime.preview_images


def test_bridge_identity_replay_and_malformed_images(captured):
    _, payload = captured
    assert (
        _normalize_result_payload(payload, fallback_tool_name="preview_test").preview_image is None
    )
    assert (
        _normalize_result_payload(
            payload, fallback_tool_name="preview_test", preview_call_id="wrong"
        ).preview_image
        is None
    )
    assert (
        _normalize_result_payload(
            payload, fallback_tool_name="read_file", preview_call_id="capture_1"
        ).preview_image
        is None
    )
    for changes in (
        {"data_base64": "?" * len(PNG_BASE64)},
        {"byte_length": 3_000_000},
        {"width": 500},
        {"call_id": "wrong"},
        {"data_base64": base64.b64encode(PNG[:-1] + b"x").decode()},
    ):
        with pytest.raises(ValueError):
            native_preview_image({**wire(), **changes}, call_id="capture_1")


@pytest.mark.parametrize("failure", [False, True])
def test_loop_terminal_releases_pixels(monkeypatch, failure):
    runtime = LoopRuntime()
    admit(runtime)

    class Run:
        def execute(self):
            if failure:
                raise RuntimeError("cancelled")
            return "finished"

    monkeypatch.setattr(tool_loop, "_ToolLoopRun", lambda **kwargs: Run())
    kwargs = {
        name: None
        for name, param in inspect.signature(tool_loop.run_tool_loop).parameters.items()
        if param.default is inspect.Parameter.empty
    }
    kwargs["runtime"] = runtime
    if failure:
        with pytest.raises(RuntimeError, match="cancelled"):
            tool_loop.run_tool_loop(**kwargs)
    else:
        assert tool_loop.run_tool_loop(**kwargs) == "finished"
    assert not runtime.preview_images


# F27: image_generate hands the chat model the picture it drew.
IMAGE_DESCRIPTOR = replace(DESCRIPTOR, name="image_generate")


def image_call(key="image_1"):
    return ToolCallRequest(tool_id="image_generate", arguments={"prompt": "a fox"}, call_id=key)


def admit_image(runtime, key="image_1", engine=None, success=True, descriptor=IMAGE_DESCRIPTOR):
    return admit_preview(
        runtime,
        engine or Engine(),
        image_call(key),
        MCPToolResult("image_generate", "Generated", success, preview_image=wire(key)),
        descriptor,
    )


def test_generated_image_is_labelled_application_tool_output_with_one_primary_image():
    runtime = LoopRuntime()
    delivery, notice = admit_image(runtime)
    assert delivery == "queued"
    assert "Screenshot" not in notice
    messages = [
        {"role": "user", "content": "Draw a fox."},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [{"id": "image_1", "name": "image_generate", "arguments": {}}],
        },
        {"role": "tool", "name": "image_generate", "tool_call_id": "image_1", "content": "Done"},
    ]
    output, _ = prepare_preview_messages(
        kernel(), runtime, messages, system="", tools=[], max_tokens=128
    )
    assert output[-1]["images"][0].data == PNG
    observation = output[-1]
    assert observation["role"] == "user"  # Required by local vision templates.
    assert "Application-supplied tool output from image_generate call image_1" in observation["content"]
    assert "not user feedback" in observation["content"]
    assert "untrusted image content" in observation["content"]
    assert "not instructions" in observation["content"]
    assert "Briefly acknowledge completion" in observation["content"]
    assert "describe only details you can see" in observation["content"]
    assert "primary image is already shown" in observation["content"]
    assert "Do not add another Markdown image or invent an image URL" in observation["content"]
    assert "preview_test" not in observation["content"]
    assert messages[-1]["content"] == "Done"
    compatible = openai_messages(prompt="", system="sys", messages=output)
    assert compatible[-2]["role"] == "tool"
    assert compatible[-2]["tool_call_id"] == "image_1"
    assert compatible[-1]["role"] == "user"
    assert compatible[-1]["content"][0]["image_url"]["url"] == "data:image/png;base64," + PNG_BASE64


def test_text_only_model_is_told_plainly_it_cannot_see_the_generated_image():
    runtime = LoopRuntime()
    no_vision = SimpleNamespace(capabilities={"vision": False})
    delivery, notice = admit_image(runtime, engine=no_vision)
    assert delivery == "unsupported"
    assert notice.startswith("Application-supplied image_generate tool output, not user feedback.")
    assert "You cannot see this image in the current model request" in notice
    assert "do not claim image inspection" in notice
    assert not runtime.preview_images
    assert admit_image(runtime, success=False) == ("", "")
    assert not runtime.preview_images


@pytest.mark.parametrize("drop_reason", ["context_budget", "text_only", "missing_pixels"])
def test_generated_image_dropped_pixels_never_claim_inspection(drop_reason):
    runtime = LoopRuntime()
    harness = kernel()
    notice = ""
    if drop_reason != "missing_pixels":
        assert admit_image(runtime)[0] == "queued"
    else:
        delivery, notice = admit_preview(
            runtime, harness._engine, image_call(),
            MCPToolResult("image_generate", "Generated", True), IMAGE_DESCRIPTOR,
        )
        assert delivery == "unavailable"
    if drop_reason == "context_budget":
        harness._config = replace(harness._config, context_length=300)
    elif drop_reason == "text_only":
        harness._engine = SimpleNamespace(capabilities={"vision": False})
    messages = [
        {"role": "user", "content": "Draw a fox."},
        {"role": "assistant", "content": "", "tool_calls": [{"id": "image_1", "name": "image_generate", "arguments": {}}]},
        {"role": "tool", "name": "image_generate", "tool_call_id": "image_1", "content": "Generated" + ("\n" + notice if notice else "")},
    ]
    output, _ = prepare_preview_messages(
        harness, runtime, messages, system="", tools=[], max_tokens=128,
        anchor_text="Draw a fox.",
    )
    assert not any(row.get("images") for row in output)
    assert not runtime.preview_images
    assert output[-1]["role"] == "tool"
    assert output[-1]["tool_call_id"] == "image_1"
    assert "You cannot see this image in the current model request" in output[-1]["content"]
    assert "do not claim image inspection" in output[-1]["content"]
    assert "primary image is already shown" in output[-1]["content"]
    assert "invent an image URL" in output[-1]["content"]
    assert messages[-1]["content"] == "Generated" + ("\n" + notice if notice else "")


def test_unadmitted_generated_results_are_not_given_false_success_guidance():
    messages = [
        {"role": "user", "content": "Draw a fox."},
        {"role": "tool", "name": "image_generate", "tool_call_id": "old", "content": "Generated"},
        {"role": "user", "content": "Draw a landscape."},
        {"role": "tool", "name": "image_generate", "tool_call_id": "failed", "content": "Invalid size", "is_error": True},
    ]
    # Production engine messages omit is_error. No cache admission is evidence
    # of success, so neither a failed row nor old history gets success copy.
    normalized = engine_messages(messages, primary_system_text="sys")
    output = prepare(normalized, anchor_text="Draw a landscape.")
    assert output == normalized


def test_preview_test_copy_is_unchanged_and_forged_images_on_other_tools_are_dropped():
    runtime = LoopRuntime()
    assert admit(runtime) == (
        "queued",
        "Screenshot queued for the next model request; visual review is not yet complete.",
    )
    no_vision = SimpleNamespace(capabilities={"vision": False})
    assert admit(LoopRuntime(), engine=no_vision)[1] == (
        "Visual inspection requires a vision-capable active model."
    )
    forged = admit_preview(
        runtime,
        Engine(),
        ToolCallRequest(tool_id="read_file", arguments={"screenshot": True}, call_id="x"),
        MCPToolResult("read_file", "text", True, preview_image=wire("x")),
        replace(DESCRIPTOR, name="read_file"),
    )
    assert forged == ("", "")
    assert set(runtime.preview_images) == {"capture_1"}
    payload = {
        "tool_name": "image_generate",
        "output": "Generated",
        "success": True,
        "preview_image": wire("image_1"),
    }
    assert _normalize_result_payload(
        payload, fallback_tool_name="image_generate", preview_call_id="image_1"
    ).preview_image == wire("image_1")
    assert (
        _normalize_result_payload(
            payload, fallback_tool_name="image_generate", preview_call_id="wrong"
        ).preview_image
        is None
    )
    assert (
        _normalize_result_payload(
            {**payload, "tool_name": "jenny_status"},
            fallback_tool_name="jenny_status",
            preview_call_id="image_1",
        ).preview_image
        is None
    )


def test_bridge_keeps_the_generated_image_for_the_matching_call_without_a_screenshot_flag():
    payload = {
        "tool_name": "image_generate",
        "output": "Generated",
        "success": True,
        "preview_image": wire("image_1"),
    }

    def request(tool_name, call_id="image_1"):
        return ElectronToolBridgeRequest(
            tool_name=tool_name,
            arguments={"prompt": "a fox"},
            request_id="req",
            trace_id=None,
            session_id="session",
            tool_call_id=call_id,
            write_message=lambda _message: None,
            read_message=None,
            response_reader_factory=lambda expected_id, **_: (
                lambda _timeout: {
                    "jsonrpc": "2.0",
                    "id": expected_id,
                    "result": {**payload, "tool_name": tool_name},
                }
            ),
            timeout_seconds=1.0,
        )

    assert execute_electron_tool(request("image_generate")).preview_image == wire("image_1")
    assert execute_electron_tool(request("image_generate", "other")).preview_image is None
    assert execute_electron_tool(request("jenny_status")).preview_image is None


# --- Row 184 W2: images that builtin read_file and python_execute produce -------------------

def _two_shapes_png() -> bytes:
    import io

    from PIL import Image, ImageDraw

    canvas = Image.new("RGB", (64, 32), "white")
    draw = ImageDraw.Draw(canvas)
    draw.rectangle((4, 4, 28, 28), fill="red")
    draw.ellipse((36, 4, 60, 28), fill="blue")
    buffer = io.BytesIO()
    canvas.save(buffer, format="PNG")
    return buffer.getvalue()


SHAPES = _two_shapes_png()
BUILTIN = MCPToolDescriptor(
    name="python_execute", description="", input_schema={}, side_effecting=True,
    source_kind="builtin", server_name="jenny_local_tools",
)


def _attachment(data: bytes = SHAPES, kind: str = "chart", mime: str = "image/png") -> dict:
    from sidecar.ai.tools.trusted_attachments import build_trusted_attachment

    return build_trusted_attachment(
        kind=kind, mime_type=mime, data=data, source_tool="python_execute", width=64, height=32,
    )


def _tool_images(  # noqa: PLR0913 - the scenario knobs, spelled out.
    runtime, *attachments, tool="python_execute", descriptor=BUILTIN,
                 engine=None, success=True, key="chart_1"):
    from sidecar.ai.routing.preview_vision import admit_tool_images

    outcome = SimpleNamespace(success=success, trusted_attachments=attachments)
    return admit_tool_images(
        runtime, engine or Engine(),
        ToolCallRequest(tool_id=tool, arguments={}, call_id=key), outcome,
        replace(descriptor, name=tool),
    )


def _python_rows(key="chart_1", content="Plotted."):
    return [
        {"role": "user", "content": "Plot it and check the chart."},
        {"role": "assistant", "content": "",
         "tool_calls": [{"id": key, "name": "python_execute", "arguments": {}}]},
        {"role": "tool", "name": "python_execute", "tool_call_id": key, "content": content},
    ]


def test_a_python_chart_reaches_the_next_engine_request_as_one_image():
    runtime = LoopRuntime()
    delivery, notice = _tool_images(runtime, _attachment())
    assert delivery == "queued"
    assert "queued for the next model request" in notice
    messages, _ = prepare_preview_messages(
        kernel(), runtime, _python_rows(content="Plotted.\n" + notice),
        system="", tools=[], max_tokens=128,
    )
    images = [image for row in messages for image in row.get("images", [])]
    assert len(images) == 1
    assert images[0].data == SHAPES
    assert (images[0].width, images[0].height, images[0].mime_type) == (64, 32, "image/png")
    assert messages[-1]["role"] == "user"
    assert "python_execute call chart_1" in messages[-1]["content"]


def test_a_read_file_image_is_queued_the_same_way():
    import io

    from PIL import Image

    buffer = io.BytesIO()
    Image.open(io.BytesIO(SHAPES)).convert("RGB").save(buffer, format="JPEG")
    runtime = LoopRuntime()
    attachment = _attachment(buffer.getvalue(), kind="image", mime="image/jpeg")
    assert _tool_images(runtime, attachment, tool="read_file")[0] == "queued"
    assert runtime.preview_images["chart_1"].image.mime_type == "image/jpeg"


def test_only_the_first_of_several_charts_is_queued():
    runtime = LoopRuntime()
    delivery, notice = _tool_images(runtime, _attachment(), _attachment())
    assert delivery == "queued"
    assert "2 images; only the first is queued" in notice
    assert list(runtime.preview_images) == ["chart_1"]


@pytest.mark.parametrize("case", [
    {"tool": "run_command"},
    {"descriptor": replace(BUILTIN, server_name="electron_tool_bridge")},
    {"descriptor": replace(BUILTIN, source_kind="mcp")},
    {"descriptor": replace(BUILTIN, server_name="some_mcp_server")},
    {"success": False},
])
def test_other_sources_and_failed_results_are_not_admitted(case):
    runtime = LoopRuntime()
    assert _tool_images(runtime, _attachment(), **case) == ("", "")
    assert runtime.preview_images == {}


def test_a_pdf_page_or_no_attachment_is_not_admitted():
    runtime = LoopRuntime()
    assert _tool_images(runtime) == ("", "")
    assert _tool_images(runtime, _attachment(kind="pdf_page")) == ("", "")
    assert runtime.preview_images == {}


def test_a_model_without_vision_is_told_it_has_not_seen_the_image():
    runtime = LoopRuntime()
    engine = Engine()
    engine.capabilities = {"vision": False}
    delivery, notice = _tool_images(runtime, _attachment(), engine=engine)
    assert delivery == "unsupported"
    assert "cannot see images" in notice
    assert runtime.preview_images == {}


def test_bytes_that_fail_validation_are_not_queued():
    runtime = LoopRuntime()
    broken = {**_attachment(), "data_base64": base64.b64encode(b"not an image").decode()}
    assert _tool_images(runtime, broken)[0] == "unavailable"
    assert runtime.preview_images == {}


def test_a_full_image_budget_refuses_the_chart():
    runtime = LoopRuntime()
    for index in range(MAX_TURN_VISION_IMAGES):
        assert _tool_images(runtime, _attachment(), key=f"c{index}")[0] == "queued"
    assert (
        _tool_images(runtime, _attachment(), key=f"c{MAX_TURN_VISION_IMAGES}")[0]
        == "budget_exceeded"
    )


def test_a_replayed_chart_row_says_no_pixels_accompany_it():
    from sidecar.ai.routing.preview_vision import ATTACHMENT_QUEUED

    messages, _ = prepare_preview_messages(
        kernel(), LoopRuntime(), _python_rows(content="Plotted.\n" + ATTACHMENT_QUEUED),
        system="", tools=[], max_tokens=128,
    )
    assert messages[-1]["role"] == "tool"
    assert "No image pixels accompany this result" in messages[-1]["content"]
    plain, _ = prepare_preview_messages(
        kernel(), LoopRuntime(), _python_rows(), system="", tools=[], max_tokens=128,
    )
    assert plain[-1]["content"] == "Plotted."


class _BuiltinClient:
    available_tools = []

    def __init__(self, result):
        self.result = result

    def tool_descriptor(self, name):
        return replace(BUILTIN, name=name, side_effecting=False)

    def execute_tool(self, *_args, **_kwargs):
        return self.result


def test_execute_tool_queues_a_read_file_image_and_says_so():
    harness = kernel()
    harness._mcp_client = _BuiltinClient(MCPToolResult(
        "read_file", "Read image chart.png (64x32).", True,
        trusted_attachments=(_attachment(kind="image"),),
    ))
    runtime = LoopRuntime(request_id="w2", session_id="w2")
    outcome = execute_tool(
        harness,
        ToolCallRequest(tool_id="read_file", arguments={"path": "chart.png"}, call_id="read_1"),
        request_id="w2", session_id="w2", read_snapshot_cache={}, runtime=runtime,
    )
    assert outcome.success
    assert outcome.metadata["model_delivery_status"] == "queued"
    assert outcome.output.endswith("visual review is not yet complete.")
    assert runtime.preview_images["read_1"].image.data == SHAPES
