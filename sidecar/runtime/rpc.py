"""JSON-RPC payload helpers shared by sidecar runtime modules."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any

from sidecar.ai.error_codes import CMP_PROTO_INVALID_ENVELOPE
from sidecar.protocol import (
    ALLOWED_NOTIFICATION_METHODS,
    API_VERSION,
    APPROVAL_EXPLAIN_METHOD,
    CATALOG_INDEX_STEP_METHOD,
    CATALOG_PURGE_METHOD,
    CATALOG_SEARCH_METHOD,
    CATALOG_STATUS_METHOD,
    CHAT_COMPACT_METHOD,
    COMMIT_GENERATE_MESSAGE_METHOD,
    CONTEXT_PREVIEW_METHOD,
    CONVERSATIONS_EMBED_STEP_METHOD,
    CONVERSATIONS_INDEX_SESSION_METHOD,
    CONVERSATIONS_INDEX_STATE_METHOD,
    CONVERSATIONS_PURGE_METHOD,
    CONVERSATIONS_SEARCH_METHOD,
    HANDOFF_GENERATE_NOTE_METHOD,
    HARDWARE_PROFILE_METHOD,
    HARDWARE_VRAM_USAGE_METHOD,
    HARNESS_INSPECT_METHOD,
    HARNESS_TURN_DIAGNOSTIC_METHOD,
    INBOUND_VERSIONED_REQUEST_METHODS,
    JSONRPC_VERSION,
    MCP_INSPECT_METHOD,
    MCP_PROMPT_GET_METHOD,
    MEMORY_ARCHIVE_PROJECT_METHOD,
    MEMORY_CHAT_SESSIONS_METHOD,
    MEMORY_CLEAR_SUPPRESSIONS_METHOD,
    MEMORY_DELETE_METHOD,
    MEMORY_EMBED_STEP_METHOD,
    MEMORY_ERASE_METHOD,
    MEMORY_EXPORT_SESSION_METHOD,
    MEMORY_IMPORT_SESSION_METHOD,
    MEMORY_LIST_METHOD,
    MEMORY_OPERATIONS_METHOD,
    MEMORY_PENDING_ACCEPT_METHOD,
    MEMORY_PENDING_DELETE_METHOD,
    MEMORY_PENDING_LIST_METHOD,
    MEMORY_PURGE_SESSION_METHOD,
    MEMORY_RECALL_METHOD,
    MEMORY_REFLECT_METHOD,
    MEMORY_REFLECTION_STATE_METHOD,
    MEMORY_RESTORE_METHOD,
    MEMORY_SAVE_METHOD,
    MEMORY_SPECIALIST_METHOD,
    MEMORY_STATUS_METHOD,
    MEMORY_UNDO_METHOD,
    MEMORY_UPDATE_METHOD,
    MODELS_LIST_METHOD,
    MODELS_OLLAMA_BLOB_METHOD,
    MODELS_RESIDENT_METHOD,
    MODELS_UNLOAD_METHOD,
    PROJECT_GENERATE_RECAP_METHOD,
    PROMPT_ENHANCE_METHOD,
    SESSION_GENERATE_TITLE_METHOD,
    SKILLS_DRAFT_FROM_CHAT_METHOD,
    SPEECH_PREPARE_METHOD,
    SPEECH_TRANSCRIBE_METHOD,
    SUGGESTIONS_GENERATE_METHOD,
    WORKSPACE_ABANDON_RESTORE_METHOD,
    WORKSPACE_ACKNOWLEDGE_RECOVERY_REVIEW_METHOD,
    WORKSPACE_APPLY_SUGGESTED_CHANGES_METHOD,
    WORKSPACE_CONFIRM_RUNTIME_CHECKPOINT_METHOD,
    WORKSPACE_LIST_CHANGE_SETS_METHOD,
    WORKSPACE_LIST_RECOVERY_REVIEW_METHOD,
    WORKSPACE_PREFLIGHT_UNDO_METHOD,
    WORKSPACE_REAPPLY_CHANGE_SET_METHOD,
    WORKSPACE_RECONCILE_RUNTIME_PREPARATIONS_METHOD,
    WORKSPACE_RELEASE_RUNTIME_CHECKPOINT_METHOD,
    WORKSPACE_RESTORE_TRASH_ENTRY_METHOD,
    WORKSPACE_UNDO_CHANGE_SET_METHOD,
)
from sidecar.runtime.diagnostics import sanitize_diagnostic_text, sanitize_diagnostic_value

_INVALID_REQUEST_CODE = -32600
_MAX_JSONRPC_METHOD_CHARS = 128
_MAX_JSONRPC_ID_CHARS = 128
_MAX_SAFE_JSON_INTEGER = (2**53) - 1


class InvalidNotificationMethodError(ValueError):
    """Raised when a notification method is not in ALLOWED_NOTIFICATION_METHODS."""


@dataclass(frozen=True)
class JsonRpcEnvelope:
    """Validated inbound JSON-RPC shape passed to runtime routing."""

    kind: str
    payload: dict[str, Any]
    method: str | None
    message_id: str | int | None
    params: dict[str, Any]


class JsonRpcEnvelopeError(ValueError):
    """A fully-read JSON object that is not a legal Jenny JSON-RPC envelope."""

    def __init__(
        self,
        reason: str,
        *,
        response_id: str | int | None,
        should_respond: bool,
    ) -> None:
        super().__init__(f"invalid JSON-RPC envelope: {reason}")
        self.reason = reason
        self.response_id = response_id
        self.should_respond = should_respond

    def response(self) -> dict[str, Any]:
        return error_response(
            self.response_id,
            code=_INVALID_REQUEST_CODE,
            message="invalid JSON-RPC request",
            data={"code": CMP_PROTO_INVALID_ENVELOPE, "reason": self.reason},
        )


def _legal_jsonrpc_id(value: Any) -> bool:
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return abs(value) <= _MAX_SAFE_JSON_INTEGER
    if isinstance(value, str):
        return bool(value.strip()) and len(value) <= _MAX_JSONRPC_ID_CHARS
    return False


def _safe_response_id(message: dict[str, Any]) -> str | int | None:
    value = message.get("id")
    return value if _legal_jsonrpc_id(value) else None


def _invalid_jsonrpc_id_reason(value: Any) -> str:
    if isinstance(value, int) and not isinstance(value, bool):
        return "id_range"
    if isinstance(value, str):
        return "id_length"
    return "id_type"


def _envelope_error(message: dict[str, Any], reason: str) -> JsonRpcEnvelopeError:
    return JsonRpcEnvelopeError(
        reason,
        response_id=_safe_response_id(message),
        should_respond="id" in message,
    )


def validate_jsonrpc_envelope(message: Any) -> JsonRpcEnvelope:
    """Validate one fully-decoded inbound JSON-RPC object without coercion."""
    if not isinstance(message, dict):
        raise JsonRpcEnvelopeError(
            "object_type", response_id=None, should_respond=True
        )
    if message.get("jsonrpc") != JSONRPC_VERSION:
        raise _envelope_error(message, "jsonrpc_version")

    has_method = "method" in message
    has_result = "result" in message
    has_error = "error" in message
    if has_method:
        if has_result or has_error:
            raise _envelope_error(message, "request_shape")
        method = message.get("method")
        if not isinstance(method, str):
            raise _envelope_error(message, "method_type")
        if not method or method != method.strip() or len(method) > _MAX_JSONRPC_METHOD_CHARS:
            raise _envelope_error(message, "method_format")
        if "id" in message and not _legal_jsonrpc_id(message.get("id")):
            raw_id = message.get("id")
            raise _envelope_error(message, _invalid_jsonrpc_id_reason(raw_id))
        raw_params = message.get("params", {})
        if not isinstance(raw_params, dict):
            raise _envelope_error(message, "params_type")
        return JsonRpcEnvelope(
            kind="request",
            payload=message,
            method=method,
            message_id=message.get("id"),
            params=raw_params,
        )

    if has_result == has_error or "params" in message:
        raise _envelope_error(message, "response_shape")
    if "id" not in message or not _legal_jsonrpc_id(message.get("id")):
        value = message.get("id")
        raise _envelope_error(message, _invalid_jsonrpc_id_reason(value))
    if has_error and not isinstance(message.get("error"), dict):
        raise _envelope_error(message, "response_error_type")
    return JsonRpcEnvelope(
        kind="response",
        payload=message,
        method=None,
        message_id=message["id"],
        params={},
    )


def request_accept_version(params: Any) -> str | None:
    if not isinstance(params, dict):
        return None
    value = params.get("accept_version")
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def error_response(
    message_id: Any,
    *,
    code: int,
    message: str,
    data: dict[str, Any] | None = None,
) -> dict[str, Any]:
    sanitized_data = sanitize_diagnostic_value(data or {})
    if not isinstance(sanitized_data, dict):
        sanitized_data = {}
    payload: dict[str, Any] = {
        "code": code,
        "message": sanitize_diagnostic_text(message, limit=512),
        "data": {**sanitized_data, "api_version": API_VERSION},
    }
    return {
        "jsonrpc": JSONRPC_VERSION,
        "id": message_id,
        "api_version": API_VERSION,
        "error": payload,
    }


def result_response(message_id: Any, result: dict[str, Any]) -> dict[str, Any]:
    payload = {**result, "api_version": API_VERSION}
    return {
        "jsonrpc": JSONRPC_VERSION,
        "id": message_id,
        "api_version": API_VERSION,
        "result": payload,
    }


def notification(method: str, params: dict[str, Any]) -> dict[str, Any]:
    if method not in ALLOWED_NOTIFICATION_METHODS:
        raise InvalidNotificationMethodError(
            f"notification method {method!r} is not declared in "
            "sidecar.protocol.ALLOWED_NOTIFICATION_METHODS"
        )
    return {
        "jsonrpc": JSONRPC_VERSION,
        "api_version": API_VERSION,
        "method": method,
        "params": {**params, "api_version": API_VERSION},
    }


def version_error_response(
    message_id: Any,
    *,
    method: str,
    accept_version: str | None,
    invalid_params_code: int,
    version_mismatch_code: str,
) -> dict[str, Any]:
    return error_response(
        message_id,
        code=invalid_params_code,
        message=f"{method} requires compatible accept_version",
        data={
            "code": version_mismatch_code,
            "expected_version": API_VERSION,
            "accept_version": accept_version,
        },
    )


def validate_accept_version(
    *,
    method: str,
    message_id: Any,
    params: Any,
    invalid_params_code: int,
    version_mismatch_code: str,
) -> dict[str, Any] | None:
    accept_version = request_accept_version(params)
    if accept_version == API_VERSION:
        return None
    return version_error_response(
        message_id,
        method=method,
        accept_version=accept_version,
        invalid_params_code=invalid_params_code,
        version_mismatch_code=version_mismatch_code,
    )


def validate_method_version(
    *,
    method: str,
    message_id: Any,
    params: Any,
    invalid_params_code: int,
    version_mismatch_code: str,
) -> dict[str, Any] | None:
    """Apply the API handshake to every known shell -> sidecar request."""
    if method not in INBOUND_VERSIONED_REQUEST_METHODS:
        return None
    return validate_accept_version(
        method=method,
        message_id=message_id,
        params=params,
        invalid_params_code=invalid_params_code,
        version_mismatch_code=version_mismatch_code,
    )


class StackNotInitializedError(RuntimeError):
    """Raised when a worker-thread RPC arrives before the first initialize."""


class _LeasedBrainView:
    """Pins ``.stack`` to one leased generation while forwarding other attributes."""

    __slots__ = ("_container", "stack")

    def __init__(self, container: Any, stack: Any) -> None:
        self._container = container
        self.stack = stack

    def __getattr__(self, name: str) -> Any:
        return getattr(self._container, name)


@contextmanager
def lease_configured_stack(brain_container: Any) -> Iterator[Any]:
    """Lease the configured stack without calling ``configure({})`` on a worker thread."""
    lease_fn = getattr(brain_container, "stack_lease", None)
    if callable(lease_fn):
        if callable(getattr(brain_container, "_stack_generation_owner", None)):
            try:
                with lease_fn(auto_configure=False) as stack:
                    yield stack
            except RuntimeError as exc:
                if "not configured" in str(exc):
                    raise StackNotInitializedError("Runtime is not initialized yet.") from exc
                raise
            return
        with lease_fn() as stack:
            yield stack
        return
    stack = getattr(brain_container, "stack", None)
    if stack is None:
        raise StackNotInitializedError("Runtime is not initialized yet.")
    yield stack


@contextmanager
def leased_brain_view(brain_container: Any) -> Iterator[Any]:
    """Yield a view whose ``.stack`` stays pinned to one leased generation."""
    with lease_configured_stack(brain_container) as stack:
        yield _LeasedBrainView(brain_container, stack)


def runtime_not_ready_response(
    message_id: Any,
    method: str,
    *,
    code: int = -32000,
    extra_data: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Standard JSON-RPC error when a worker RPC lands before the first initialize."""
    data: dict[str, Any] = {"reason": "runtime_not_ready"}
    if extra_data:
        data.update(extra_data)
    return error_response(message_id, code=code, message=f"{method}: runtime not ready", data=data)


DEFAULT_MAX_ACTIVE_HARDWARE_PROFILE_WORKERS = 2
# Manual compaction runs a real model inference; one at a time is plenty and
# bounds GPU/queue pressure (JCA-004).
DEFAULT_MAX_ACTIVE_COMPACT_WORKERS = 1
DEFAULT_MAX_ACTIVE_MCP_INSPECT_WORKERS = 1
AUXILIARY_FAMILY_BY_METHOD: dict[str, str] = {
    CONTEXT_PREVIEW_METHOD: "context_preview",
    MODELS_LIST_METHOD: "models",
    MODELS_UNLOAD_METHOD: "models",
    # Its own family: a quick resident-model read. Sharing "models" let the two
    # engine reads of one listModels (each waiting out a down model server)
    # hold both slots at launch and reject it with a worker-cap WARN.
    MODELS_RESIDENT_METHOD: "resident",
    # Its own family: read-only manifest disk reads that contend with nothing in
    # "models", and llama-server-ipc-handlers.js fans out OLLAMA_SOURCE_BATCH (4)
    # of them at once. Sharing a cap of 2 rejected half of every batch, and the
    # caller caches that rejection as "no GGUF source" for 30s.
    MODELS_OLLAMA_BLOB_METHOD: "blob",
    # Dictation: CPU speech recognition off the dispatch loop. The engine's own
    # lock runs one load or clip at a time; the family admits three so the
    # transcribe of a short clip can queue behind the prepare its press fired
    # instead of being refused while the model is still loading, even when an
    # Esc-discarded transcribe is still finishing ahead of both.
    SPEECH_PREPARE_METHOD: "speech",
    SPEECH_TRANSCRIBE_METHOD: "speech",
    # Audited read-only memory methods backed by shared SQLite (RLock) under stack_lease().
    # memory.policy_epoch and memory.apply touch per-stack PolicyEpochFence and stay deferred.
    MEMORY_STATUS_METHOD: "memory",
    MEMORY_LIST_METHOD: "memory",
    MEMORY_PENDING_LIST_METHOD: "memory",
    MEMORY_RECALL_METHOD: "memory",
    MEMORY_OPERATIONS_METHOD: "memory",
    MEMORY_CHAT_SESSIONS_METHOD: "memory",
    MEMORY_REFLECTION_STATE_METHOD: "memory",
    MEMORY_EXPORT_SESSION_METHOD: "memory",
    # Audited SQLite-backed memory write methods: off the lifecycle loop;
    # MemoryStore._lock (RLock) serializes SQLite writes so rapid sequential
    # loops and concurrent UI writes queue on the lock instead of tripping
    # CMP_RESOURCE_EXCEEDED.
    MEMORY_SAVE_METHOD: "memory_write",
    MEMORY_UPDATE_METHOD: "memory_write",
    MEMORY_DELETE_METHOD: "memory_write",
    MEMORY_UNDO_METHOD: "memory_write",
    MEMORY_RESTORE_METHOD: "memory_write",
    MEMORY_ERASE_METHOD: "memory_write",
    MEMORY_SPECIALIST_METHOD: "memory_write",
    MEMORY_PENDING_ACCEPT_METHOD: "memory_write",
    MEMORY_PENDING_DELETE_METHOD: "memory_write",
    MEMORY_CLEAR_SUPPRESSIONS_METHOD: "memory_write",
    MEMORY_ARCHIVE_PROJECT_METHOD: "memory_write",
    MEMORY_PURGE_SESSION_METHOD: "memory_write",
    MEMORY_IMPORT_SESSION_METHOD: "memory_write",
    # Harness read-only snapshots under stack_lease().
    HARNESS_INSPECT_METHOD: "harness",
    HARNESS_TURN_DIAGNOSTIC_METHOD: "harness",
    # Memory vector indexing (row 58 W4): one step at a time, off the dispatch loop.
    MEMORY_EMBED_STEP_METHOD: "memory_index",
    HARDWARE_VRAM_USAGE_METHOD: "probe",
    SUGGESTIONS_GENERATE_METHOD: "inference",
    COMMIT_GENERATE_MESSAGE_METHOD: "inference",
    # Row 112 model-written chat name: preemptible through chat.cancel.
    SESSION_GENERATE_TITLE_METHOD: "inference",
    # Row 247 rewrite of an unsent draft: preemptible through chat.cancel.
    PROMPT_ENHANCE_METHOD: "inference",
    # Row 60 W4 /handoff note: one generation, preemptible through chat.cancel.
    HANDOFF_GENERATE_NOTE_METHOD: "inference",
    # Row 280 personal project recap: one generation, preemptible through chat.cancel.
    PROJECT_GENERATE_RECAP_METHOD: "inference",
    # Row 289 explanation of a waiting request: one generation, preemptible through chat.cancel.
    APPROVAL_EXPLAIN_METHOD: "inference",
    # Row 281 chat-to-skill draft: one generation, preemptible through chat.cancel.
    SKILLS_DRAFT_FROM_CHAT_METHOD: "inference",
    # Background reflection (row 58 W2): preemptible through chat.cancel.
    MEMORY_REFLECT_METHOD: "inference",
    WORKSPACE_LIST_CHANGE_SETS_METHOD: "workspace_recovery",
    WORKSPACE_PREFLIGHT_UNDO_METHOD: "workspace_recovery",
    WORKSPACE_UNDO_CHANGE_SET_METHOD: "workspace_recovery",
    WORKSPACE_REAPPLY_CHANGE_SET_METHOD: "workspace_recovery",
    WORKSPACE_RESTORE_TRASH_ENTRY_METHOD: "workspace_recovery",
    # WO-26: same off-loop family as above (journal store I/O, never the dispatch loop).
    WORKSPACE_LIST_RECOVERY_REVIEW_METHOD: "workspace_recovery",
    WORKSPACE_ACKNOWLEDGE_RECOVERY_REVIEW_METHOD: "workspace_recovery",
    WORKSPACE_ABANDON_RESTORE_METHOD: "workspace_recovery",
    WORKSPACE_CONFIRM_RUNTIME_CHECKPOINT_METHOD: "workspace_recovery",
    WORKSPACE_RELEASE_RUNTIME_CHECKPOINT_METHOD: "workspace_recovery",
    WORKSPACE_RECONCILE_RUNTIME_PREPARATIONS_METHOD: "workspace_recovery",
    # Plan Plus C4: shares the single recovery worker so an apply never races an undo.
    WORKSPACE_APPLY_SUGGESTED_CHANGES_METHOD: "workspace_recovery",
    # Semantic catalog: index steps and purges write the index one at a time;
    # searches and status reads stay available while a step runs.
    CATALOG_INDEX_STEP_METHOD: "catalog",
    CATALOG_PURGE_METHOD: "catalog",
    CATALOG_SEARCH_METHOD: "catalog_read",
    CATALOG_STATUS_METHOD: "catalog_read",
    # Conversation index: writes (index/purge/embed) one at a time; searches and
    # the state read stay available while a write runs.
    CONVERSATIONS_INDEX_SESSION_METHOD: "conversation_index",
    CONVERSATIONS_PURGE_METHOD: "conversation_index",
    CONVERSATIONS_EMBED_STEP_METHOD: "conversation_index",
    CONVERSATIONS_SEARCH_METHOD: "conversation_read",
    CONVERSATIONS_INDEX_STATE_METHOD: "conversation_read",
}
DEFAULT_MAX_WORKERS_BY_FAMILY: dict[str, int] = {
    "context_preview": 2,
    # listModels() fans out up to 3 concurrent engine reads (primary + ollama + chatgpt),
    # plus occasional concurrent UI/tool catalog reads.
    "models": 4,
    "resident": 2,
    # Must stay >= OLLAMA_SOURCE_BATCH in services/main/llama-server-ipc-handlers.js.
    "blob": 4,
    "speech": 3,
    "memory": 4,
    "memory_write": 4,
    "memory_index": 1,
    "harness": 2,
    "probe": 1,
    "inference": 1,
    "workspace_recovery": 1,
    "catalog": 1,
    "catalog_read": 2,
    "conversation_index": 1,
    "conversation_read": 2,
}
AUXILIARY_WORKER_METHODS = frozenset((
    HARDWARE_PROFILE_METHOD,
    CHAT_COMPACT_METHOD,
    MCP_INSPECT_METHOD,
    MCP_PROMPT_GET_METHOD,
    *AUXILIARY_FAMILY_BY_METHOD,
))
