"""Tool execution contracts."""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping

from sidecar.ai.error_codes import (  # noqa: F401
    CMP_TOOL_CAP_EXCEEDED,
    CMP_TOOL_COERCED_ARGS_REJECTED,
)
from sidecar.ai.execution_policy import BUILTIN_MCP_SERVER_NAME
from sidecar.ai.tools.argument_coercion import (
    ignored_argument_note,  # noqa: F401  (re-exported beside the validator)
    repair_known_spellings,
    repair_stringified_values,
)
from sidecar.exceptions import CompanionError

_CWD_ALIASES = (("cwd", "workdir"), ("cwd", "working_directory"))
# (canonical, alias). The file tools disagree on path/file_path, so each accepts the
# other's name; a wrong name used to be ignored silently on an open schema (row 129, A4/A5).
_TOOL_ARGUMENT_ALIASES: dict[str, tuple[tuple[str, str], ...]] = {
    "write_file": (("path", "file_path"), ("content", "file_content")),
    "delete_file": (("path", "file_path"),),
    "read_file": (("path", "file_path"),),
    "edit_file": (("file_path", "path"),),
    "list_dir": (("path", "directory"), ("path", "dir")),
    "glob_files": (("path", "directory"),),
    "grep_search": (("path", "directory"),),
    "run_command": _CWD_ALIASES,
    "run_temp_script": _CWD_ALIASES,
    "monitor": _CWD_ALIASES,
}
# Row 34: the user-only change evidence a failed scripted call keeps on
# ``ToolExecutionFailure.result_metadata`` and its failed outcome's metadata.
TOOL_FAILURE_RESULT_METADATA_KEYS = ("diffs", "scripted_change_review")
TOOL_FAILURE_ERROR_DETAIL_KEYS = (
    "category",
    "classification",
    "error_type",
    "provider_code",
    "terminal_subcode",
    "journal_state",
    "error_message",
    "operation_id",
    "generation_id",
    "completion_status",
    "expected_size",
    "current_size",
    "expected_mtime_ns",
    "current_mtime_ns",
    "expected_sha256",
    "current_sha256",
    "content_changed",
    "payload_length",
    "offending_hunk",
    "failure_class",
    "effects",
    "precondition_id",
    "remediation",
    "failed_phase",
    "phase_timings_json",
    "trace_id",
    "idempotency_key",
)


@dataclass(frozen=True)
class ToolHandlerResult:
    output: str
    success: bool = True
    generated_artifacts: tuple[dict[str, object], ...] = ()
    error_code: str | None = None
    metadata: dict[str, object] = field(default_factory=dict)
    # WIDE-019 typed side channel: bounded first-party media payloads (see
    # sidecar/ai/tools/trusted_attachments.py). Never rendered into `output`;
    # admission provenance rules apply downstream in tool_execution.
    trusted_attachments: tuple[dict[str, object], ...] = ()

    @property
    def content(self) -> str:
        return self.output


def validate_tool_arguments(
    *,
    tool_name: str,
    arguments: object,
    input_schema: dict[str, Any] | None,
    prune_empty_optional_arrays: bool = False,
) -> dict[str, object]:
    if not isinstance(arguments, dict):
        raise _validation_error(tool_name, "arguments must be an object")
    arguments, _aliases = canonicalize_tool_arguments(
        tool_name=tool_name,
        arguments=arguments,
    )
    schema = input_schema if isinstance(input_schema, dict) else {}
    if prune_empty_optional_arrays:
        arguments = _prune_empty_optional_arrays(arguments, schema)
    _validate_value(tool_name, arguments, schema or {"type": "object"}, path="")
    return arguments


def executor_prunes_empty_optional_arrays(descriptor: object) -> bool:
    """Whether the tool's executor revalidates and runs the pruned arguments.

    Only the builtin server does; a caller that merely checks arguments may
    tolerate `[]` for those tools alone, or the executor receives it unpruned.
    """

    return getattr(descriptor, "server_name", "") == BUILTIN_MCP_SERVER_NAME


def validate_descriptor_arguments(
    tool_name: str, arguments: object, descriptor: Any
) -> dict[str, object]:
    """Validate against a descriptor's schema, as tolerant as its executor is."""

    return validate_tool_arguments(
        tool_name=tool_name,
        arguments=arguments,
        input_schema=descriptor.input_schema,
        prune_empty_optional_arrays=executor_prunes_empty_optional_arrays(descriptor),
    )


def _prune_empty_optional_arrays(
    arguments: dict[str, object],
    schema: dict[str, Any],
) -> dict[str, object]:
    """Drop `[]` for optional array keys whose schema demands minItems >= 1.

    Models often send an empty list to mean "not provided"; the handler should
    see the key absent. Required keys (including those required by an anyOf
    branch) and arrays that accept empty lists are left untouched.
    """

    properties = schema.get("properties")
    if not isinstance(properties, dict):
        return arguments
    required: set[object] = set(schema.get("required") or ())
    for option in schema.get("anyOf") or ():
        if isinstance(option, dict):
            required.update(option.get("required") or ())
    pruned = dict(arguments)
    for key, child_schema in properties.items():
        if key in required or pruned.get(key) != [] or not isinstance(child_schema, dict):
            continue
        minimum = child_schema.get("minItems")
        if (
            child_schema.get("type") == "array"
            and isinstance(minimum, int)
            and not isinstance(minimum, bool)
            and minimum >= 1
        ):
            del pruned[key]
    return pruned


def canonicalize_tool_arguments(
    *,
    tool_name: str,
    arguments: dict[str, object],
) -> tuple[dict[str, object], tuple[dict[str, str], ...]]:
    """Collapse accepted aliases into the execution keys or fail on ambiguity.

    Alias conflicts are rejected instead of resolved by precedence. This keeps
    policy, approval, snapshots, and the eventual handler bound to the same
    values regardless of model key order.
    """

    normalized = dict(arguments)
    aliases: list[dict[str, str]] = []
    for canonical_key, alias_key in _TOOL_ARGUMENT_ALIASES.get(tool_name, ()):
        if alias_key not in normalized:
            continue
        if canonical_key in normalized and normalized[alias_key] in (None, ""):
            # A model filling the other name with "" or null means "not given", not a conflict.
            normalized.pop(alias_key)
            continue
        if canonical_key in normalized and normalized[canonical_key] != normalized[alias_key]:
            raise ToolExecutionFailure(
                code=CMP_TOOL_COERCED_ARGS_REJECTED,
                message=(
                    f"tool '{tool_name}' rejected conflicting arguments "
                    f"'{canonical_key}' and '{alias_key}'"
                ),
                retryable=False,
            )
        if canonical_key not in normalized:
            normalized[canonical_key] = normalized[alias_key]
        normalized.pop(alias_key, None)
        aliases.append({"from": alias_key, "to": canonical_key})
    normalized = repair_stringified_values(tool_name, normalized)
    return repair_known_spellings(tool_name, normalized), tuple(aliases)


def validation_detail(message: str) -> str:
    """A validation failure's text without its ``tool 'x' rejected malformed arguments:`` prefix."""
    return message.partition("rejected malformed arguments: ")[2] or message


def strip_private_arguments(arguments: Mapping[str, object]) -> dict[str, object]:
    """Drop runtime-bookkeeping ``_jenny_*`` keys the model must not see or sign."""
    return {str(k): v for k, v in arguments.items() if not str(k).startswith("_jenny_")}


def _validate_value(
    tool_name: str,
    value: object,
    schema: dict[str, Any],
    *,
    path: str,
) -> None:
    any_of = schema.get("anyOf")
    if isinstance(any_of, list) and any_of:
        base_schema = {key: item for key, item in schema.items() if key != "anyOf"}
        for option in any_of:
            if not isinstance(option, dict):
                continue
            candidate_schema = {**base_schema, **option}
            try:
                _validate_value(tool_name, value, candidate_schema, path=path)
                break
            except ToolExecutionFailure:
                continue
        else:
            raise _validation_error(
                tool_name,
                f"{_describe_path(path)} must satisfy one of the allowed argument shapes"
                + _describe_any_of_failure(any_of, base_schema, value=value, path=path),
            )

    enum_values = schema.get("enum")
    if isinstance(enum_values, list) and value not in enum_values:
        allowed = ", ".join(repr(item) for item in enum_values)
        raise _validation_error(tool_name, f"{_describe_path(path)} must be one of: {allowed}")

    schema_type = schema.get("type")
    if schema_type is None:
        if "properties" not in schema and "required" not in schema:
            return
        schema_type = "object"
    if isinstance(schema_type, list):
        _validate_type_union(tool_name, value, schema, schema_type, path=path)
        return
    validator = _TYPE_VALIDATORS.get(schema_type) if isinstance(schema_type, str) else None
    if validator is None:
        # An unknown or malformed type must not wave every value through.
        raise _validation_error(
            tool_name, f"{_describe_path(path)} has an unsupported schema type: {schema_type!r}"
        )
    validator(tool_name, value, schema, path=path)


def _validate_null(tool_name: str, value: object, schema: dict[str, Any], *, path: str) -> None:
    if value is not None:
        raise _validation_error(tool_name, f"{_describe_path(path)} must be null")


def _validate_string(tool_name: str, value: object, schema: dict[str, Any], *, path: str) -> None:
    if not isinstance(value, str):
        raise _validation_error(tool_name, f"{_describe_path(path)} must be a string")
    _validate_string_constraints(tool_name, value, schema, path=path)


def _validate_boolean(tool_name: str, value: object, schema: dict[str, Any], *, path: str) -> None:
    if not isinstance(value, bool):
        raise _validation_error(tool_name, f"{_describe_path(path)} must be a boolean")


def _validate_integer(tool_name: str, value: object, schema: dict[str, Any], *, path: str) -> None:
    if isinstance(value, bool) or not isinstance(value, int):
        raise _validation_error(tool_name, f"{_describe_path(path)} must be an integer")
    _validate_numeric_bounds(tool_name, value, schema, path=path)


def _validate_number(tool_name: str, value: object, schema: dict[str, Any], *, path: str) -> None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise _validation_error(tool_name, f"{_describe_path(path)} must be a number")
    try:
        numeric = float(value)
    except OverflowError:
        # A several-hundred-digit int has no float: for the schema it is
        # not finite, not an escaping exception (tool review C1 #2).
        raise _validation_error(tool_name, f"{_describe_path(path)} must be finite") from None
    if not math.isfinite(numeric):
        raise _validation_error(tool_name, f"{_describe_path(path)} must be finite")
    _validate_numeric_bounds(tool_name, numeric, schema, path=path)


def _validate_type_union(
    tool_name: str,
    value: object,
    schema: dict[str, Any],
    members: list[Any],
    *,
    path: str,
) -> None:
    """``"type": [...]``: the value must satisfy at least one member type."""
    # enum / anyOf already ran against the whole schema; re-check only the type.
    base_schema = {key: item for key, item in schema.items() if key not in {"anyOf", "enum"}}
    for member in members:
        try:
            _validate_value(tool_name, value, {**base_schema, "type": member}, path=path)
            return
        except ToolExecutionFailure:
            continue
    allowed = ", ".join(str(member) for member in members) or "none"
    raise _validation_error(tool_name, f"{_describe_path(path)} must be one of types: {allowed}")


def _validate_object(
    tool_name: str,
    value: object,
    schema: dict[str, Any],
    *,
    path: str,
) -> None:
    if not isinstance(value, dict):
        raise _validation_error(tool_name, f"{_describe_path(path)} must be an object")
    required = schema.get("required")
    if isinstance(required, list):
        for key in required:
            if isinstance(key, str) and key not in value:
                missing_path = f"{path}.{key}" if path else key
                raise _validation_error(
                    tool_name,
                    f"missing required {_describe_path(missing_path)}",
                )
    properties = schema.get("properties")
    known_properties = properties if isinstance(properties, dict) else {}
    for key, child_value in value.items():
        child_schema = known_properties.get(key)
        child_path = f"{path}.{key}" if path else str(key)
        if isinstance(child_schema, dict):
            _validate_value(tool_name, child_value, child_schema, path=child_path)
            continue
        additional = schema.get("additionalProperties", True)
        if additional is False:
            raise _validation_error(
                tool_name,
                f"unexpected {_describe_path(child_path)}",
            )
        if isinstance(additional, dict):
            _validate_value(tool_name, child_value, additional, path=child_path)


def _validate_array(
    tool_name: str,
    value: object,
    schema: dict[str, Any],
    *,
    path: str,
) -> None:
    if not isinstance(value, list):
        raise _validation_error(tool_name, f"{_describe_path(path)} must be an array")
    minimum = schema.get("minItems")
    if isinstance(minimum, int) and not isinstance(minimum, bool) and len(value) < minimum:
        raise _validation_error(
            tool_name,
            f"{_describe_path(path)} must contain >= {minimum} items",
        )
    maximum = schema.get("maxItems")
    if isinstance(maximum, int) and not isinstance(maximum, bool) and len(value) > maximum:
        raise _validation_error(
            tool_name,
            f"{_describe_path(path)} must contain <= {maximum} items",
        )
    if schema.get("uniqueItems") is True:
        normalized = [
            json.dumps(item, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
            for item in value
        ]
        if len(set(normalized)) != len(normalized):
            raise _validation_error(tool_name, f"{_describe_path(path)} must contain unique items")
    item_schema = schema.get("items")
    if not isinstance(item_schema, dict):
        return
    for index, item in enumerate(value):
        item_path = f"{path}[{index}]" if path else f"[{index}]"
        _validate_value(tool_name, item, item_schema, path=item_path)


_TYPE_VALIDATORS: dict[str, Callable[..., None]] = {
    "null": _validate_null,
    "object": _validate_object,
    "array": _validate_array,
    "string": _validate_string,
    "boolean": _validate_boolean,
    "integer": _validate_integer,
    "number": _validate_number,
}


def _validate_string_constraints(
    tool_name: str,
    value: str,
    schema: dict[str, Any],
    *,
    path: str,
) -> None:
    minimum = schema.get("minLength")
    if isinstance(minimum, int) and not isinstance(minimum, bool) and len(value) < minimum:
        raise _validation_error(
            tool_name,
            f"{_describe_path(path)} must be at least {minimum} characters",
        )
    maximum = schema.get("maxLength")
    if isinstance(maximum, int) and not isinstance(maximum, bool) and len(value) > maximum:
        raise _validation_error(
            tool_name,
            f"{_describe_path(path)} must be at most {maximum} characters",
        )
    pattern = schema.get("pattern")
    if isinstance(pattern, str):
        try:
            matches = re.search(pattern, value) is not None
        except re.error as error:
            raise _validation_error(tool_name, f"schema pattern is invalid: {error}") from error
        if not matches:
            raise _validation_error(tool_name, f"{_describe_path(path)} has an invalid format")


def _validate_numeric_bounds(
    tool_name: str,
    value: int | float,
    schema: dict[str, Any],
    *,
    path: str,
) -> None:
    minimum = schema.get("minimum")
    if isinstance(minimum, (int, float)) and value < minimum:
        raise _validation_error(tool_name, f"{_describe_path(path)} must be >= {minimum}")
    maximum = schema.get("maximum")
    if isinstance(maximum, (int, float)) and value > maximum:
        raise _validation_error(tool_name, f"{_describe_path(path)} must be <= {maximum}")


def _describe_path(path: str) -> str:
    return "arguments" if not path else f"argument '{path}'"


_MAX_ANY_OF_SHAPES_CHARS = 300
_MAX_ANY_OF_CAUSE_CHARS = 200


def _bounded_text(text: str, limit: int) -> str:
    return text if len(text) <= limit else f"{text[: limit - 1]}…"


def _describe_any_of_option(option: dict[str, Any], base_schema: dict[str, Any]) -> str:
    """Compact shape of one anyOf option: discriminating values and required keys."""
    option_type = option.get("type")
    if option_type is None and ("properties" in option or "required" in option):
        option_type = "object"
    if option_type is None:
        option_type = base_schema.get("type")
    if option_type == "object":
        parts: list[str] = []
        properties = option.get("properties")
        for name, sub_schema in properties.items() if isinstance(properties, dict) else ():
            if not isinstance(sub_schema, dict):
                continue
            if "const" in sub_schema:
                values: list[Any] = [sub_schema["const"]]
            elif isinstance(sub_schema.get("enum"), list):
                values = sub_schema["enum"]
            else:
                continue
            parts.append(f"{name}: " + "|".join(repr(item) for item in values))
        required = option.get("required")
        if isinstance(required, list) and required:
            parts.append("required: " + ", ".join(str(key) for key in required))
        return "{" + ", ".join(parts) + "}" if parts else "object"
    if "const" in option:
        return repr(option["const"])
    if isinstance(option.get("enum"), list):
        return "|".join(repr(item) for item in option["enum"])
    if isinstance(option_type, list):
        return "|".join(str(member) for member in option_type)
    return str(option_type) if isinstance(option_type, str) else "any"


def _shared_any_of_cause(
    any_of: list[Any], base_schema: dict[str, Any], *, value: object, path: str
) -> str:
    """The failure every option inherits from the keys no option overrides, if any."""
    overridden = {key for option in any_of if isinstance(option, dict) for key in option}
    if "properties" in overridden:
        overridden.add("additionalProperties")
    shared = {key: item for key, item in base_schema.items() if key not in overridden}
    try:
        _validate_value("", value, shared, path=path)
    except ToolExecutionFailure as error:
        return validation_detail(error.message)
    return ""


def _describe_any_of_failure(
    any_of: list[Any], base_schema: dict[str, Any], *, value: object, path: str
) -> str:
    shapes = " | ".join(
        _describe_any_of_option(option, base_schema)
        for option in any_of
        if isinstance(option, dict)
    )
    text = f": {_bounded_text(shapes, _MAX_ANY_OF_SHAPES_CHARS)}" if shapes else ""
    cause = _shared_any_of_cause(any_of, base_schema, value=value, path=path)
    if cause:
        text += f" (every shape failed: {_bounded_text(cause, _MAX_ANY_OF_CAUSE_CHARS)})"
    return text


def _validation_error(tool_name: str, message: str) -> "ToolExecutionFailure":
    return ToolExecutionFailure(
        code=CMP_TOOL_COERCED_ARGS_REJECTED,
        message=f"tool '{tool_name}' rejected malformed arguments: {message}",
        retryable=False,
    )


class ToolExecutionFailure(CompanionError):
    """Raised when a tool fails during execution."""

    effects: str

    def __init__(
        self,
        *,
        code: str,
        message: str,
        retryable: bool = False,
        error_details: Mapping[str, object] | None = None,
    ) -> None:
        super().__init__(code, message, retryable=retryable)
        details = error_details or {}
        for key in TOOL_FAILURE_ERROR_DETAIL_KEYS:
            setattr(self, key, str(details.get(key) or "").strip())
        # User-only result metadata a failed call still produced (row 34:
        # ``TOOL_FAILURE_RESULT_METADATA_KEYS``). Never part of
        # ``to_error_data``, model text or logs.
        self.result_metadata: dict[str, object] = {}

    def to_error_data(self) -> dict[str, str]:
        return {
            key: value
            for key in TOOL_FAILURE_ERROR_DETAIL_KEYS
            if (value := str(getattr(self, key, "") or "").strip())
        }
