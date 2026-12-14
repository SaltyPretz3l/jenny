"""Codex CLI-backed engine transport.

Jenny owns sessions, tools, memory, and approvals. This engine uses Codex CLI
only as a ChatGPT-authenticated model subprocess and rejects CLI-owned tool
events before they can become runtime behavior.
"""

from __future__ import annotations

import json
import logging
import uuid
from contextlib import suppress
from pathlib import Path
from typing import Any, Generator

from sidecar.ai.engines.base import BaseEngine, EngineMessage, clamp_timeout_to_deadline
from sidecar.ai.engines.codex_cli_process import (
    CodexCliProcessResult,
    RunProcess,
    _raise_if_cancelled,
    _run_codex_process,
)
from sidecar.ai.engines.codex_cli_transport import (
    _CMD_METACHARACTERS,
    _JENNY_STRUCTURED_TRANSPORT_INSTRUCTIONS,
    _JENNY_TRANSPORT_INSTRUCTIONS,
    _agent_message_parts,
    _assemble_prompt,
    _catalog_tool_names,
    _discard_output_schema,
    _malformed_structured_result,
    _output_schema,
    _output_schema_flag_rejected,
    _parse_jsonl_output,
    _resolves_to_batch_shim,
    _structured_result,
    _structured_tools_enabled,
    _warn_batch_shim_once,
)
from sidecar.ai.engines.response_format import ResponseFormat
from sidecar.ai.tools.inband_parser import extract_inband_tool_calls_detailed
from sidecar.ai.tools.models import GenerationResult, StreamChunk
from sidecar.runtime.local_engine.request_context import (
    clear_request_context as _clear_request_context,
)
from sidecar.runtime.local_engine.request_context import (
    consume_provider_call_purpose,
    current_diagnostics_store,
    install_request_context,
)
from sidecar.runtime.local_engine.request_context import (
    request_id as active_request_id,
)

_DEFAULT_COMMAND = "codex"
_DEFAULT_MODEL = "codex-cli/default"
_MODEL_PREFIX = "codex-cli/"
_CODEX_REASONING_EFFORTS = frozenset({"none", "minimal", "low", "medium", "high", "xhigh"})


logger = logging.getLogger(__name__)


class CodexCliEngine(BaseEngine):
    """Run one noninteractive Codex CLI request per generation."""

    MODEL_RESIDENCY = "cli"

    def __init__(
        self,
        *,
        command: str | None = None,
        runtime_root: str | Path | None = None,
        request_timeout_seconds: int = 300,
        run_process: RunProcess | None = None,
    ) -> None:
        self.command = str(command or _DEFAULT_COMMAND).strip() or _DEFAULT_COMMAND
        self.runtime_root = Path(runtime_root) if runtime_root is not None else None
        self.request_timeout_seconds = int(request_timeout_seconds or 300)
        self._run_process = run_process or _run_codex_process
        self._loaded_model = _DEFAULT_MODEL
        self._turn_diagnostics_store: Any = None
        # Set once a CLI too old for --output-schema rejects the flag.
        self._structured_tools_unsupported = False

    @property
    def model_name(self) -> str:
        return self._loaded_model

    def set_turn_diagnostics_store(self, store: Any | None) -> None:
        self._turn_diagnostics_store = store

    def begin_request_context(self, *, request_id: str, **kwargs: Any) -> None:
        install_request_context(self, request_id=request_id, **kwargs)

    def clear_request_context(self, *, request_id: str | None = None) -> None:
        _clear_request_context(self, request_id=request_id)

    @staticmethod
    def _record_diagnostic(store: Any, request_id: str, method: str, **kwargs: Any) -> None:
        if store is None or not request_id:
            return
        try:
            getattr(store, method)(request_id=request_id, **kwargs)
        except Exception:  # noqa: BLE001 - diagnostics never break inference.
            pass

    @property
    def supports_inband_tool_calling(self) -> bool:
        return True

    def load_model(self, model_path: str) -> None:
        token = str(model_path or "").strip()
        self._loaded_model = token or _DEFAULT_MODEL

    def generate(  # noqa: PLR0913 - matches BaseEngine transport contract.
        self,
        prompt: str,
        max_tokens: int = 256,
        temperature: float = 0.7,
        reasoning_effort: str | None = None,
        prompt_cache_enabled: bool = False,
        system: str = "",
        messages: list[EngineMessage] | None = None,
        response_format: ResponseFormat | None = None,
        cancel_handle: Any = None,
    ) -> str:
        return self._generate(
            prompt=prompt,
            max_tokens=max_tokens,
            temperature=temperature,
            reasoning_effort=reasoning_effort,
            prompt_cache_enabled=prompt_cache_enabled,
            system=system,
            messages=messages,
            response_format=response_format,
            cancel_handle=cancel_handle,
        )

    def _generate(  # noqa: PLR0913 - mirrors generate with cancellation support.
        self,
        prompt: str,
        max_tokens: int = 256,
        temperature: float = 0.7,
        reasoning_effort: str | None = None,
        prompt_cache_enabled: bool = False,
        system: str = "",
        messages: list[EngineMessage] | None = None,
        response_format: ResponseFormat | None = None,
        cancel_handle: Any = None,
        wall_clock_deadline: float | None = None,
        tools: list[dict[str, Any]] | None = None,
        structured_out: list[GenerationResult] | None = None,
    ) -> str:
        _ = max_tokens, temperature, prompt_cache_enabled, response_format
        runtime_root = self._ensure_runtime_root()
        schema_path: Path | None = None

        def run_cli() -> CodexCliProcessResult:
            return self._run_process(
                command=self.command,
                args=self._build_args(
                    runtime_root,
                    reasoning_effort=reasoning_effort,
                    output_schema_path=schema_path,
                ),
                input_text=_assemble_prompt(
                    prompt=prompt,
                    system=system,
                    messages=messages,
                    structured=schema_path is not None,
                ),
                cwd=runtime_root,
                timeout_seconds=clamp_timeout_to_deadline(
                    self.request_timeout_seconds,
                    wall_clock_deadline,
                ),
                cancel_handle=cancel_handle,
            )

        _raise_if_cancelled(cancel_handle)
        store = current_diagnostics_store(self)
        request_id = active_request_id(self)
        purpose = consume_provider_call_purpose(self) or "turn"
        outcome = "failed"
        finish_reason: str | None = "error"

        def record_event(event: dict[str, Any]) -> None:
            self._record_diagnostic(store, request_id, "record_first_chunk")
            usage = event.get("usage")
            if isinstance(usage, dict):
                self._record_diagnostic(
                    store, request_id, "record_provider_usage",
                    prompt_eval_count=usage.get("input_tokens"),
                    eval_count=usage.get("output_tokens"),
                    cached_tokens=usage.get("cached_input_tokens"), provider_label="codex-cli",
                )

        self._record_diagnostic(
            store, request_id, "record_provider_request", think_enabled=bool(reasoning_effort),
            num_predict=None, temperature=temperature, message_count=len(messages or []),
            tool_count=len(tools or []), tool_capable=tools is not None, purpose=purpose,
            provider_reasoning_effort=reasoning_effort,
        )
        try:
            schema_path = self._write_output_schema(runtime_root, tools)
            result = run_cli()
            if schema_path is not None and _output_schema_flag_rejected(result):
                # clap refused the flag before any model call; retry this turn
                # on the text bridge and stop offering the schema.
                self._structured_tools_unsupported = True
                _discard_output_schema(schema_path)
                schema_path = None
                logger.warning(
                    "Codex CLI rejected --output-schema; using the text tool bridge.",
                    extra={"event": "ai.engines.codex_cli.structured_tools_unsupported"},
                )
                result = run_cli()
            _raise_if_cancelled(cancel_handle)
            if result.exit_code != 0:
                with suppress(RuntimeError):
                    _parse_jsonl_output(result.stdout, on_event=record_event)
                raise RuntimeError(f"Codex CLI exited with status {result.exit_code}.")
            parts = _agent_message_parts(result.stdout, on_event=record_event)
            # A reply that is not the schema object (a CLI that ignored the
            # schema) falls through to the text bridge below.
            structured = (
                _structured_result(parts, _catalog_tool_names(tools), structured_out)
                or _malformed_structured_result(parts, structured_out)
                if schema_path is not None
                else None
            )
            content = structured.content if structured is not None else "".join(parts).strip()
            if content:
                self._record_diagnostic(store, request_id, "record_first_chunk")
            # In-band tool-call markup is not visible output; count only what the user sees.
            parsed = structured or (
                self._tool_result(content, tools) if tools is not None else None
            )
            visible = parsed.content if parsed is not None else content
            self._record_diagnostic(
                store, request_id, "record_buffered_visible_output",
                text=visible, reason="codex_cli",
            )
            if visible:
                self._record_diagnostic(store, request_id, "mark_buffered_visible_output_flushed")
            outcome = "completed"
            finish_reason = parsed.finish_reason if parsed is not None else "stop"
            return content
        finally:
            _discard_output_schema(schema_path)
            if getattr(cancel_handle, "cancelled", False) is True:
                outcome = "cancelled"
                finish_reason = None
            self._record_diagnostic(
                store, request_id, "complete_provider_request",
                outcome=outcome, finish_reason=finish_reason,
            )

    def stream(  # noqa: PLR0913 - matches BaseEngine transport contract.
        self,
        prompt: str,
        max_tokens: int = 256,
        temperature: float = 0.7,
        reasoning_effort: str | None = None,
        prompt_cache_enabled: bool = False,
        system: str = "",
        messages: list[EngineMessage] | None = None,
        response_format: ResponseFormat | None = None,
        cancel_handle: Any = None,
    ) -> Generator[StreamChunk, None, None]:
        yield self._generate(
            prompt=prompt,
            max_tokens=max_tokens,
            temperature=temperature,
            reasoning_effort=reasoning_effort,
            prompt_cache_enabled=prompt_cache_enabled,
            system=system,
            messages=messages,
            response_format=response_format,
            cancel_handle=cancel_handle,
        )

    def generate_with_tools(  # noqa: PLR0913 - matches BaseEngine transport contract.
        self,
        prompt: str,
        tools: list[dict[str, Any]],
        max_tokens: int = 256,
        temperature: float = 0.7,
        reasoning_effort: str | None = None,
        prompt_cache_enabled: bool = False,
        system: str = "",
        messages: list[EngineMessage] | None = None,
        response_format: ResponseFormat | None = None,
    ) -> GenerationResult:
        structured: list[GenerationResult] = []
        content = self._generate(
            prompt=prompt,
            max_tokens=max_tokens,
            temperature=temperature,
            reasoning_effort=reasoning_effort,
            prompt_cache_enabled=prompt_cache_enabled,
            system=system,
            messages=messages,
            response_format=response_format,
            cancel_handle=None,
            tools=tools,
            structured_out=structured,
        )
        return structured[0] if structured else self._tool_result(content, tools)

    @staticmethod
    def _tool_result(content: str, tools: list[dict[str, Any]]) -> GenerationResult:
        known_tool_names = frozenset(
            str(tool.get("name") or tool.get("tool_id") or "").strip()
            for tool in tools
            if isinstance(tool, dict)
        )
        extraction = extract_inband_tool_calls_detailed(content, known_tool_names)
        if extraction.calls:
            return GenerationResult(
                content=extraction.remaining_text,
                tool_calls=extraction.calls,
                finish_reason="tool_calls",
            )
        return GenerationResult(
            content=content,
            finish_reason="stop",
            inband_tool_call_parse_failed=extraction.failed_attempt,
        )

    def stream_with_tools(  # noqa: PLR0913 - BaseEngine transport contract.
        self,
        prompt: str,
        tools: list[dict[str, Any]],
        max_tokens: int = 256,
        temperature: float = 0.7,
        reasoning_effort: str | None = None,
        prompt_cache_enabled: bool = False,
        system: str = "",
        messages: list[EngineMessage] | None = None,
        response_format: ResponseFormat | None = None,
        cancel_handle: Any = None,
        wall_clock_deadline: float | None = None,
    ) -> Generator[StreamChunk, None, GenerationResult]:
        structured: list[GenerationResult] = []
        content = self._generate(
            prompt=prompt,
            max_tokens=max_tokens,
            temperature=temperature,
            reasoning_effort=reasoning_effort,
            prompt_cache_enabled=prompt_cache_enabled,
            system=system,
            messages=messages,
            response_format=response_format,
            cancel_handle=cancel_handle,
            wall_clock_deadline=wall_clock_deadline,
            tools=tools,
            structured_out=structured,
        )
        result = structured[0] if structured else self._tool_result(content, tools)
        if result.content:
            yield result.content
        return result

    def _build_args(
        self,
        runtime_root: Path,
        *,
        reasoning_effort: str | None = None,
        output_schema_path: Path | None = None,
    ) -> list[str]:
        # Pinned containment profile. Every flag here is a Jenny decision the
        # user's ~/.codex/config.toml must not be able to reopen: the CLI reads
        # that file on every `exec`, so anything we do not override explicitly
        # is whatever the machine happens to be configured for.
        #
        # --sandbox/--cd/--ephemeral/--skip-git-repo-check already bounded
        # writes and network. The `-c` overrides close the remaining hole,
        # which is unapproved *reads* and CLI-owned tooling: an approval prompt
        # that could escalate out of read-only, MCP servers the user configured
        # for some other project, and the CLI's own web search. Jenny owns
        # tools; the CLI is a model transport.
        #
        # Only flags `codex exec` itself parses belong here; clap rejects an
        # unknown flag and the whole turn fails. `--ask-for-approval` is a
        # TUI-only flag (codex-cli 0.153.3 rejects it on exec). Exec defaults
        # to approval "never" but drops that default when the user's config
        # sets `approvals_reviewer = "auto_review"`, so the policy is pinned
        # with `-c` instead. `--ignore-user-config` is deliberately not used:
        # Jenny sets no minimum CLI version and older CLIs reject the flag, and
        # `codex-cli/default` means the model the user's config selects. The
        # per-key `-c` overrides work on every CLI version.
        args = [
            "exec",
            "--json",
            "--ephemeral",
            "--skip-git-repo-check",
            "--cd",
            str(runtime_root),
            "--sandbox",
            "read-only",
            "-c",
            'approval_policy="never"',
            "-c",
            "mcp_servers={}",
            "-c",
            "tools.web_search=false",
            "-c",
            "features.shell_tool=false",
            "-c",
            "features.view_image=false",
            # features.unified_exec=false is deliberately absent: CLI 0.159.2
            # and 0.160.0 ignore it (still reports true), so pinning it would
            # falsely imply native exec is off. The sandbox and tripwire hold.
            "-c",
            'sandbox_mode="read-only"',
        ]
        normalized_effort = str(reasoning_effort or "").strip().lower()
        if normalized_effort in _CODEX_REASONING_EFFORTS:
            args.extend(["-c", f'model_reasoning_effort="{normalized_effort}"'])
        custom_model = _custom_model_override(self._loaded_model)
        if custom_model:
            args.extend(["--model", custom_model])
        if output_schema_path is not None:
            args.extend(["--output-schema", str(output_schema_path)])
            args.extend(
                [
                    "-c",
                    "developer_instructions="
                    + json.dumps(_JENNY_STRUCTURED_TRANSPORT_INSTRUCTIONS),
                ]
            )
        elif _resolves_to_batch_shim(self.command):
            # cmd.exe re-parses a .cmd/.bat shim's arguments and treats the
            # angle brackets in the instructions as redirection, failing every
            # turn. The desktop app hands over the native executable; a bare
            # npm shim keeps working without the instruction layer.
            _warn_batch_shim_once(self.command)
        else:
            args.extend(
                ["-c", "developer_instructions=" + json.dumps(_JENNY_TRANSPORT_INSTRUCTIONS)]
            )
        args.append("-")
        return args

    def _write_output_schema(
        self, runtime_root: Path, tools: list[dict[str, Any]] | None
    ) -> Path | None:
        if self._structured_tools_unsupported or not _structured_tools_enabled():
            return None
        names = _catalog_tool_names(tools)
        if not names:
            return None
        # One file per request: concurrent turns share the runtime root.
        path = runtime_root / f"jenny-output-schema-{uuid.uuid4().hex}.json"
        if _resolves_to_batch_shim(self.command) and set(str(path)) & _CMD_METACHARACTERS:
            # cmd.exe would split the path argument; keep the text bridge.
            return None
        try:
            path.write_text(json.dumps(_output_schema(names)), encoding="utf-8")
        except OSError:
            return None
        return path

    def _ensure_runtime_root(self) -> Path:
        if self.runtime_root is None:
            raise RuntimeError("Codex CLI runtime root is not configured")
        self.runtime_root.mkdir(parents=True, exist_ok=True)
        return self.runtime_root


def _custom_model_override(model_id: str) -> str:
    token = str(model_id or "").strip()
    if token.lower() in {"", _DEFAULT_MODEL, "codex-cli"}:
        return ""
    if token.lower().startswith(_MODEL_PREFIX):
        token = token[len(_MODEL_PREFIX) :].strip()
    return "" if token.lower() == "default" else token


def _bounded_text(value: str, *, limit: int = 500) -> str:
    token = str(value or "").strip()
    if len(token) <= limit:
        return token
    return f"{token[:limit]}..."
