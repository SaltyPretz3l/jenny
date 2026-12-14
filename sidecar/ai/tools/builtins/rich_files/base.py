"""Shared rich-file validation, bounded I/O, result envelopes, and serialization."""

from __future__ import annotations

import hashlib
import json
import mimetypes
import stat as stat_module
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from sidecar.ai.error_codes import (
    CMP_TOOL_INVALID_PATH,
    CMP_TOOL_RICH_FILES_DEPENDENCY_MISSING,
    CMP_TOOL_RICH_FILES_MIME_MISMATCH,
    CMP_TOOL_RICH_FILES_TOO_LARGE,
    CMP_TOOL_RICH_FILES_UNSUPPORTED,
)
from sidecar.ai.tools.builtins.file_state import open_regular_file
from sidecar.ai.tools.builtins.filesystem_common import (
    refuse_sensitive_read,
    workspace_relative_path,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure, ToolHandlerResult
from sidecar.ai.tools.sanitization import sanitize_tool_output
from sidecar.ai.tools.workspace import WorkspaceGuard

# Defaults mirror filesystem_content.py's MAX_MEDIA_FILE_BYTES (25 MiB) so
# rich-file inspect can swap in the existing PDF/image loaders without
# changing user-visible behavior.
DEFAULT_MAX_SOURCE_BYTES = 25 * 1024 * 1024
MAX_RICH_INSPECT_OUTPUT_CHARS = 12_000
MAX_RICH_INSPECT_STRING_CHARS = 2_000
MAX_RICH_INSPECT_SUMMARY_STRING_CHARS = 512
MAX_RICH_INSPECT_WARNINGS = 8

RichFileAdapter = Literal[
    "pdf",
    "image",
    "spreadsheet",
    "document",
    "presentation",
    "notebook",
]


@dataclass(frozen=True)
class RichFileSource:
    """A workspace-relative source path that has been validated for inspection."""

    workspace_path: str  # POSIX-style workspace-relative path
    absolute_path: Path
    mime_type: str
    size_bytes: int
    sha256: str  # "" when the source was not read (unsupported suffix)
    # The bounded bytes ``sha256`` was computed from; adapters parse these
    # instead of reopening the file, so the inspected bytes are the hashed ones.
    raw: bytes | None = field(default=None, repr=False, compare=False)


@dataclass(frozen=True)
class RichInspectFailure:
    """Adapter-level structured failure that does not crash the turn."""

    adapter: RichFileAdapter
    reason: str
    error_code: str
    install_hint: str | None = None


@dataclass(frozen=True)
class RichInspectResult:
    """The shared result envelope every rich-file adapter returns.

    Adapters fill ``summary`` per format.
    """

    status: Literal["inspected", "unavailable", "unsupported"]
    adapter: RichFileAdapter
    source: RichFileSource
    summary: dict[str, Any] = field(default_factory=dict)
    warnings: tuple[str, ...] = ()
    failure: RichInspectFailure | None = None


class RichSourceValidator:
    """Resolves and validates a rich-file source against a workspace.

    Stateless except for the workspace handle; safe to instantiate per call.
    """

    def __init__(
        self,
        workspace: WorkspaceGuard,
        *,
        max_bytes: int = DEFAULT_MAX_SOURCE_BYTES,
        expected_mime_prefix: str | None = None,
        supported_suffixes: frozenset[str] | None = None,
    ) -> None:
        self._workspace = workspace
        self._max_bytes = max_bytes
        self._expected_mime_prefix = expected_mime_prefix
        self._supported_suffixes = supported_suffixes

    def validate(self, *, requested_path: str, adapter: RichFileAdapter) -> RichFileSource:
        """Resolve, check and read the source once (bounded).

        A suffix outside ``supported_suffixes`` is returned unread (empty
        ``sha256``, no ``raw``) so the adapter can report it as unsupported.
        """

        if not isinstance(requested_path, str) or not requested_path.strip():
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message="rich-file inspect requires a non-empty 'path' string",
                retryable=False,
            )
        absolute = self._workspace.resolve_read_path(requested_path)
        refuse_sensitive_read(absolute, self._workspace.root, requested_path)
        try:
            stat_result = absolute.stat()
        except OSError as error:
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message=f"failed to stat {requested_path}: {error}",
                retryable=False,
            ) from error
        if not stat_module.S_ISREG(stat_result.st_mode):
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message=f"path is not a regular file: {requested_path}",
                retryable=False,
            )

        workspace_root = self._workspace.require_root().resolve()
        display_path = workspace_relative_path(absolute, workspace_root)

        size = stat_result.st_size
        if size > self._max_bytes:
            raise ToolExecutionFailure(
                code=CMP_TOOL_RICH_FILES_TOO_LARGE,
                message=(
                    f"file exceeds {self._max_bytes} byte limit "
                    f"({size} bytes): {display_path}"
                ),
                retryable=False,
            )

        mime_type, _ = mimetypes.guess_type(absolute.name)
        if mime_type is None:
            mime_type = ""

        if (
            self._expected_mime_prefix is not None
            and mime_type
            and not mime_type.startswith(self._expected_mime_prefix)
        ):
            raise ToolExecutionFailure(
                code=CMP_TOOL_RICH_FILES_MIME_MISMATCH,
                message=(
                    f"{adapter} adapter expected MIME prefix "
                    f"'{self._expected_mime_prefix}' but got '{mime_type}' for {display_path}"
                ),
                retryable=False,
            )

        if not mime_type and self._expected_mime_prefix is not None:
            raise ToolExecutionFailure(
                code=CMP_TOOL_RICH_FILES_UNSUPPORTED,
                message=(
                    f"could not determine MIME type for {display_path}; "
                    f"{adapter} adapter requires a known MIME"
                ),
                retryable=False,
            )

        if (
            self._supported_suffixes is not None
            and absolute.suffix.lower() not in self._supported_suffixes
        ):
            return RichFileSource(
                workspace_path=display_path,
                absolute_path=absolute,
                mime_type=mime_type,
                size_bytes=size,
                sha256="",
            )

        raw = read_bounded_file_bytes(
            absolute,
            max_bytes=self._max_bytes,
            message=f"file exceeds {self._max_bytes} byte limit while reading: {display_path}",
            authorized_root=workspace_root,
            code=CMP_TOOL_RICH_FILES_TOO_LARGE,
        )

        return RichFileSource(
            workspace_path=display_path,
            absolute_path=absolute,
            mime_type=mime_type,
            size_bytes=len(raw),
            sha256=hashlib.sha256(raw).hexdigest(),
            raw=raw,
        )


def validate_rich_file_source(  # noqa: PLR0913 - keyword-only mirror of the validator
    *,
    requested_path: str,
    workspace: WorkspaceGuard,
    adapter: RichFileAdapter,
    max_bytes: int = DEFAULT_MAX_SOURCE_BYTES,
    expected_mime_prefix: str | None = None,
    supported_suffixes: frozenset[str] | None = None,
) -> RichFileSource:
    """Convenience wrapper for adapters that only need a one-shot validation."""

    validator = RichSourceValidator(
        workspace,
        max_bytes=max_bytes,
        expected_mime_prefix=expected_mime_prefix,
        supported_suffixes=supported_suffixes,
    )
    return validator.validate(requested_path=requested_path, adapter=adapter)


def source_bytes(
    source: RichFileSource,
    *,
    workspace: WorkspaceGuard,
    max_bytes: int,
    message: str,
) -> bytes:
    """The bytes validation read, or a bounded read for a source built without them."""

    if source.raw is not None:
        return source.raw
    return read_bounded_file_bytes(
        source.absolute_path,
        max_bytes=max_bytes,
        authorized_root=workspace.require_root(),
        message=message,
    )


def string_argument(arguments: dict[str, object], key: str, *, required: bool = False) -> str:
    value = arguments.get(key)
    if value is None and not required:
        return ""
    if not isinstance(value, str) or (required and not value.strip()):
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"tool argument '{key}' must be a non-empty string",
            retryable=False,
        )
    return value.strip()


def build_dependency_missing_result(
    *,
    adapter: RichFileAdapter,
    source: RichFileSource,
    dependency: str,
    install_hint: str | None = None,
) -> RichInspectResult:
    """Build an unavailable result for a missing optional dependency."""

    return RichInspectResult(
        status="unavailable",
        adapter=adapter,
        source=source,
        failure=RichInspectFailure(
            adapter=adapter,
            reason=f"{adapter} adapter requires {dependency} which is not installed",
            error_code=CMP_TOOL_RICH_FILES_DEPENDENCY_MISSING,
            install_hint=install_hint,
        ),
    )


def build_unsupported_result(
    *,
    adapter: RichFileAdapter,
    source: RichFileSource,
    reason: str,
) -> RichInspectResult:
    """Helper for format-level rejections that should not crash the turn."""

    return RichInspectResult(
        status="unsupported",
        adapter=adapter,
        source=source,
        failure=RichInspectFailure(
            adapter=adapter,
            reason=reason,
            error_code=CMP_TOOL_RICH_FILES_UNSUPPORTED,
        ),
    )


def rich_source_to_metadata(source: RichFileSource) -> dict[str, object]:
    """Return model-facing source metadata without absolute local paths."""

    return {
        "path": source.workspace_path,
        "mime_type": source.mime_type,
        "size_bytes": source.size_bytes,
        "sha256": source.sha256,
    }


def rich_failure_to_metadata(failure: RichInspectFailure | None) -> dict[str, object] | None:
    if failure is None:
        return None
    payload: dict[str, object] = {
        "adapter": failure.adapter,
        "reason": failure.reason,
        "error_code": failure.error_code,
    }
    if failure.install_hint:
        payload["install_hint"] = failure.install_hint
    return payload


def rich_inspect_result_payload(result: RichInspectResult) -> dict[str, object]:
    """Serialize a rich inspect result into the stable tool output envelope."""

    return {
        "status": result.status,
        "adapter": result.adapter,
        "source": rich_source_to_metadata(result.source),
        "summary": _sanitize_model_payload(result.summary),
        "warnings": _serialize_warnings(result.warnings),
        "failure": rich_failure_to_metadata(result.failure),
    }


def rich_inspect_result_to_tool_result(result: RichInspectResult) -> ToolHandlerResult:
    """Convert adapter results into bounded ToolHandlerResult output/metadata."""

    payload = rich_inspect_result_payload(result)
    output, bounded_payload = _bounded_json_output(payload)
    metadata = {
        "result_kind": f"{result.adapter}_inspect",
        **bounded_payload,
    }
    return ToolHandlerResult(
        output=output,
        success=result.status == "inspected",
        error_code=(
            result.failure.error_code if result.failure is not None
            else CMP_TOOL_RICH_FILES_DEPENDENCY_MISSING if result.status == "unavailable"
            else CMP_TOOL_RICH_FILES_UNSUPPORTED if result.status == "unsupported"
            else None
        ),
        metadata=metadata,
    )


def _sanitize_model_payload(value: object) -> object:
    if isinstance(value, dict):
        sanitized: dict[str, object] = {}
        for raw_key, raw_child in value.items():
            key = str(raw_key)
            if key == "absolute_path":
                continue
            sanitized[key] = _sanitize_model_payload(raw_child)
        return sanitized
    if isinstance(value, (list, tuple)):
        return [_sanitize_model_payload(item) for item in value]
    if isinstance(value, Path):
        return value.name
    if isinstance(value, str) and value.lstrip().lower().startswith("data:"):
        return "[data URI omitted]"
    if isinstance(value, str) and len(value) > MAX_RICH_INSPECT_STRING_CHARS:
        return sanitize_tool_output(
            value,
            max_chars=MAX_RICH_INSPECT_STRING_CHARS,
            tool_name="rich_file_inspect",
        )
    return value


def _serialize_warnings(warnings: tuple[str, ...]) -> list[str]:
    serialized = [
        sanitize_tool_output(
            warning,
            max_chars=MAX_RICH_INSPECT_SUMMARY_STRING_CHARS,
            tool_name="rich_file_inspect",
        )
        for warning in warnings[:MAX_RICH_INSPECT_WARNINGS]
    ]
    if len(warnings) > MAX_RICH_INSPECT_WARNINGS:
        serialized.append("additional warnings truncated")
    return serialized


def _bounded_json_output(payload: dict[str, object]) -> tuple[str, dict[str, object]]:
    normalized = json.loads(json.dumps(payload, ensure_ascii=False, default=str))
    raw = _compact_json(normalized)
    if len(raw) <= MAX_RICH_INSPECT_OUTPUT_CHARS:
        return raw, normalized

    normalized["truncated"] = True
    _trim_summary_for_output(normalized.get("summary"))
    warnings = normalized.get("warnings")
    if isinstance(warnings, list):
        normalized["warnings"] = [str(item)[:320] for item in warnings[:5]]
    raw = _compact_json(normalized)
    if len(raw) <= MAX_RICH_INSPECT_OUTPUT_CHARS:
        return raw, normalized

    normalized["summary"] = {"truncated": True}
    raw = _compact_json(normalized)
    if len(raw) <= MAX_RICH_INSPECT_OUTPUT_CHARS:
        return raw, normalized

    fallback = {
        "status": normalized.get("status"),
        "adapter": normalized.get("adapter"),
        "source": normalized.get("source"),
        "summary": {"truncated": True},
        "warnings": ["rich inspect output truncated to fit model budget"],
        "failure": normalized.get("failure"),
        "truncated": True,
    }
    raw = _compact_json(fallback)
    if len(raw) <= MAX_RICH_INSPECT_OUTPUT_CHARS:
        return raw, fallback

    minimal = {
        "status": normalized.get("status"),
        "adapter": normalized.get("adapter"),
        "summary": {"truncated": True},
        "warnings": ["rich inspect output truncated to fit model budget"],
        "failure": normalized.get("failure"),
        "truncated": True,
    }
    return _compact_json(minimal), minimal


def _compact_json(payload: object) -> str:
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":"))


def _trim_summary_for_output(summary: object) -> None:
    if not isinstance(summary, dict):
        return
    pages = summary.get("pages")
    if isinstance(pages, list):
        for page in pages:
            if isinstance(page, dict) and isinstance(page.get("text_excerpt"), str):
                page["text_excerpt"] = sanitize_tool_output(
                    page["text_excerpt"],
                    max_chars=320,
                    tool_name="rich_file_inspect",
                )
    for key, value in list(summary.items()):
        if isinstance(value, str) and len(value) > MAX_RICH_INSPECT_SUMMARY_STRING_CHARS:
            summary[key] = sanitize_tool_output(
                value,
                max_chars=MAX_RICH_INSPECT_SUMMARY_STRING_CHARS,
                tool_name="rich_file_inspect",
            )


def read_bounded_file_bytes(
    path: Path,
    *,
    max_bytes: int,
    message: str = "rich-file source changed beyond rich-file size limit",
    authorized_root: Path | None = None,
    code: str = CMP_TOOL_RICH_FILES_UNSUPPORTED,
) -> bytes:
    """Read at most ``max_bytes``; past it, fail with ``code`` and ``message``."""

    content = bytearray()
    total = 0
    try:
        with open_regular_file(path, "rb", authorized_root=authorized_root) as handle:
            while True:
                chunk = handle.read(65_536)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise ToolExecutionFailure(
                        code=code,
                        message=message,
                        retryable=False,
                    )
                content.extend(chunk)
    except OSError as error:
        # Callers read before their parse guard; a file error after validation
        # is a structured failure, never a raw exception (or a raw path).
        raise ToolExecutionFailure(
            code=CMP_TOOL_RICH_FILES_UNSUPPORTED,
            message="rich-file source could not be read",
            retryable=False,
        ) from error
    return bytes(content)


def integer_cap(
    arguments: dict[str, object],
    key: str,
    *,
    default: int,
    maximum: int,
    tool_name: str,
) -> int:
    value = arguments.get(key)
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int) or value < 1 or value > maximum:
        raise ToolExecutionFailure(
            code=CMP_TOOL_RICH_FILES_UNSUPPORTED,
            message=f"{tool_name} argument '{key}' must be an integer from 1 to {maximum}",
            retryable=False,
        )
    return value


def parse_integer_caps(
    arguments: dict[str, object],
    specs: Mapping[str, tuple[int, int]],
    *,
    tool_name: str,
) -> dict[str, int]:
    """Parse ``{arg_key: (default, maximum)}`` integer caps for a rich-file adapter."""
    return {
        key: integer_cap(arguments, key, default=default, maximum=maximum, tool_name=tool_name)
        for key, (default, maximum) in specs.items()
    }


def run_rich_inspect(  # noqa: PLR0913 - shared rich-file adapter envelope.
    *,
    arguments: dict[str, object],
    workspace: WorkspaceGuard,
    adapter: RichFileAdapter,
    inspect_fn: Callable[[RichFileSource, bytes], RichInspectResult],
    max_bytes: int = DEFAULT_MAX_SOURCE_BYTES,
    expected_mime_prefix: str | None = None,
    supported_suffixes: frozenset[str] | None = None,
    prepare: Callable[[RichFileSource], RichInspectResult | None] | None = None,
    source_label: str | None = None,
    validate_fn: Callable[..., RichFileSource] = validate_rich_file_source,
) -> ToolHandlerResult:
    """Validate, check dependencies, read bounded bytes, and wrap adapter results."""
    requested_path = string_argument(arguments, "path", required=True)
    source = validate_fn(
        requested_path=requested_path,
        workspace=workspace,
        adapter=adapter,
        max_bytes=max_bytes,
        expected_mime_prefix=expected_mime_prefix,
        supported_suffixes=supported_suffixes,
    )
    if (
        supported_suffixes is not None
        and source.absolute_path.suffix.lower() not in supported_suffixes
    ):
        return rich_inspect_result_to_tool_result(
            build_unsupported_result(
                adapter=adapter,
                source=source,
                reason=f"{adapter}_format_unsupported",
            )
        )
    if prepare is not None:
        early = prepare(source)
        if early is not None:
            return rich_inspect_result_to_tool_result(early)
    raw = source_bytes(
        source,
        workspace=workspace,
        max_bytes=max_bytes,
        message=f"{source_label or adapter} source changed beyond rich-file size limit",
    )
    try:
        result = inspect_fn(source, raw)
    except ToolExecutionFailure:
        raise
    except Exception:  # noqa: BLE001
        return rich_inspect_result_to_tool_result(
            build_unsupported_result(
                adapter=adapter,
                source=source,
                reason=f"{adapter}_parse_failed",
            )
        )
    return rich_inspect_result_to_tool_result(result)
