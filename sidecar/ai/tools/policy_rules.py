"""The decision sources ``policy.evaluate_tool_policy`` consults, in precedence order.

User rules (matched on descriptor metadata and the raw call arguments: path
prefix, action, command prefix/exact), then a stored legacy per-tool policy, then
the built-in per-tool defaults. services/tools/tool-policy-evaluator.js mirrors
these semantics and the defaults table for the Electron-side evaluator.
"""

from __future__ import annotations

import ntpath
import posixpath
import re
from collections.abc import Mapping
from dataclasses import replace
from typing import Any

from sidecar.ai.config_models import ToolPolicyRule, ToolPolicySnapshot
from sidecar.ai.tools.command_prefix import command_matches_exact, command_matches_prefix
from sidecar.ai.tools.tool_families import _LazyManifestMap, manifest_policy_defaults

POLICY_DECISION_AUTO = "auto"
POLICY_DECISION_ASK = "ask"
POLICY_DECISION_DENY = "deny"
_VALID_POLICY_DECISIONS = frozenset(
    {POLICY_DECISION_AUTO, POLICY_DECISION_ASK, POLICY_DECISION_DENY}
)
_LEGACY_POLICY_DECISION_PRIORITY = {
    POLICY_DECISION_AUTO: 1,
    POLICY_DECISION_ASK: 2,
    POLICY_DECISION_DENY: 3,
}
_DELEGATE_COMPATIBILITY_TOOL_IDS = (
    "delegate",
    "subagent_run",
    "subagent_batch",
)
_RULE_HIT_STAGE = {
    POLICY_DECISION_DENY: "user_deny",
    POLICY_DECISION_AUTO: "user_allow",
    POLICY_DECISION_ASK: "user_ask",
}
# Row 252: "Ask before" made in Settings for one project. It outranks every allow, and only a
# person's answer to the call settles it: not Auto, not a saved grant.
FRESH_ASK_STAGE = "user_ask_fresh"
_UNCLEAR_COMMAND_REASON = (
    "part of this command could not be checked against the command rules of this project"
)
# Lazily derived from services/tools/tool-manifest.json (`policy_default` field)
# so Electron and Python share one source of truth without startup disk I/O.
_DEFAULT_TOOL_DEFAULTS: Mapping[str, str] = _LazyManifestMap(manifest_policy_defaults)
_WINDOWS_DRIVE_PATH_RE = re.compile(r"^[A-Za-z]:($|[\\/])")
_UNC_PATH_RE = re.compile(r"^[\\/]{2}[^\\/]+[\\/][^\\/]+")


def _descriptor_name(descriptor: Any) -> str:
    return str(getattr(descriptor, "name", "") or "").strip()


def _policy_tool_ids_for_descriptor(descriptor_name: str) -> tuple[str, ...]:
    if descriptor_name == "delegate":
        return _DELEGATE_COMPATIBILITY_TOOL_IDS
    return (descriptor_name,)


def _legacy_policy_for_descriptor(
    snapshot: ToolPolicySnapshot,
    descriptor_name: str,
    action: str = "",
) -> tuple[str, str] | None:
    selected: tuple[str, str] | None = None
    if action and ":" not in descriptor_name:
        for tool_name in _policy_tool_ids_for_descriptor(descriptor_name):
            composite_name = f"{tool_name}:{action}"
            decision = snapshot.legacy_decision_for(composite_name)
            if decision not in _VALID_POLICY_DECISIONS:
                continue
            if selected is None or (
                _LEGACY_POLICY_DECISION_PRIORITY[decision]
                > _LEGACY_POLICY_DECISION_PRIORITY[selected[1]]
            ):
                selected = (composite_name, decision)
        if selected is not None:
            return selected
    for tool_name in _policy_tool_ids_for_descriptor(descriptor_name):
        decision = snapshot.legacy_decision_for(tool_name)
        if decision not in _VALID_POLICY_DECISIONS:
            continue
        if selected is None or (
            _LEGACY_POLICY_DECISION_PRIORITY[decision]
            > _LEGACY_POLICY_DECISION_PRIORITY[selected[1]]
        ):
            selected = (tool_name, decision)
    return selected


def _descriptor_family(descriptor: Any) -> str:
    return str(getattr(descriptor, "tool_family", "") or "").strip()


def _descriptor_source_kind(descriptor: Any) -> str:
    return str(getattr(descriptor, "source_kind", "") or "").strip()


def _descriptor_server_name(descriptor: Any) -> str:
    return str(getattr(descriptor, "server_name", "") or "").strip()


def _path_argument(arguments: dict[str, Any]) -> str:
    value = arguments.get("path")
    if value is None:
        value = arguments.get("file_path")
    return str(value or "").strip()


def _is_windows_like_policy_path(value: str) -> bool:
    return (
        "\\" in value
        or _WINDOWS_DRIVE_PATH_RE.match(value) is not None
        or _UNC_PATH_RE.match(value) is not None
    )


def _strip_trailing_policy_separators(value: str) -> str:
    out = value
    while len(out) > 1 and out.endswith("/") and re.match(r"^[a-z]:/$", out, re.IGNORECASE) is None:
        out = out[:-1]
    return out


def _normalize_policy_path_for_match(value: str, *, windows_like: bool) -> str:
    raw = str(value or "").strip()
    if not raw:
        return ""
    normalizer = ntpath.normpath if windows_like else posixpath.normpath
    normalized = normalizer(raw).replace("\\", "/")
    if not windows_like and normalized.startswith("//"):
        # posixpath.normpath keeps exactly two leading slashes (POSIX leaves
        # "//" implementation-defined); the JS evaluator collapses them, so
        # "//etc" must match a "/etc" rule here as well (tool review C1 #7).
        normalized = normalized[1:]
    if windows_like:
        normalized = normalized.casefold()
        if re.match(r"^[a-z]:\.?$", normalized, re.IGNORECASE):
            return f"{normalized[0]}:/"
    return _strip_trailing_policy_separators(normalized)


def _is_root_policy_prefix(value: str) -> bool:
    return value == "/" or re.match(r"^[a-z]:/$", value, re.IGNORECASE) is not None


def _path_prefix_matches(path_value: str, prefix_value: str) -> bool:
    raw_path = str(path_value or "").strip()
    raw_prefix = str(prefix_value or "").strip()
    if not raw_path or not raw_prefix:
        return False
    windows_like = _is_windows_like_policy_path(raw_path) or _is_windows_like_policy_path(
        raw_prefix
    )
    normalized_path = _normalize_policy_path_for_match(
        raw_path,
        windows_like=windows_like,
    )
    normalized_prefix = _normalize_policy_path_for_match(
        raw_prefix,
        windows_like=windows_like,
    )
    if not normalized_path or not normalized_prefix:
        return False
    return (
        normalized_path == normalized_prefix
        or (
            _is_root_policy_prefix(normalized_prefix)
            and normalized_path.startswith(normalized_prefix)
        )
        or normalized_path.startswith(f"{normalized_prefix}/")
    )


def _rule_matches(
    rule: ToolPolicyRule,
    *,
    descriptor: Any,
    arguments: dict[str, Any],
    mode: str,
) -> bool:
    match = rule.match
    return all(
        (
            not match.tool_id
            or match.tool_id in _policy_tool_ids_for_descriptor(_descriptor_name(descriptor)),
            # Electron-authored rules are scoped by tool_id; matching uses the raw call argument.
            not match.action or match.action == str(arguments.get("action") or ""),
            not match.tool_family or match.tool_family == _descriptor_family(descriptor),
            not match.source_kind or match.source_kind == _descriptor_source_kind(descriptor),
            not match.mcp_server or match.mcp_server == _descriptor_server_name(descriptor),
            not match.mode or str(mode or "") in match.mode,
            not match.path_prefix
            or _path_prefix_matches(_path_argument(arguments), match.path_prefix),
            # Row 103: a command rule only ever matches run_command's own argument.
            _command_rule_matches(match, descriptor=descriptor, arguments=arguments),
        )
    )


def _command_rule_matches(match: Any, *, descriptor: Any, arguments: dict[str, Any]) -> bool:
    # `is None`, never truthiness: an empty key must not read as "no command key" (whole tool).
    if match.command_start is not None:  # what it says about the command: _start_answer
        # Imported here and below: most projects have no such rule, and startup need not load it.
        from sidecar.ai.tools.command_start import COMMAND_TOOLS

        return _descriptor_name(descriptor) in COMMAND_TOOLS
    if match.command_prefix is None and match.command_exact is None:
        return True
    if _descriptor_name(descriptor) != "run_command":
        return False
    command = arguments.get("command")
    prefix = match.command_prefix
    if prefix is not None and not command_matches_prefix(command, prefix):
        return False
    if match.command_cwd is not None and not _runs_in_folder(
        arguments.get("cwd"), match.command_cwd
    ):
        return False
    return match.command_exact is None or command_matches_exact(command, match.command_exact)


def _runs_in_folder(cwd: object, folder: str) -> bool:
    """No ``cwd`` is the project folder."""
    if cwd is None:
        return True
    if not isinstance(cwd, str):
        return False
    wanted = cwd.strip()
    return wanted in {"", "."} or (
        _path_prefix_matches(wanted, folder) and _path_prefix_matches(folder, wanted)
    )


def _start_answer(rule: ToolPolicyRule, tool_name: str, arguments: dict[str, Any]) -> str:
    start = rule.match.command_start
    if start is None:
        return "match"
    from sidecar.ai.tools.command_start import match_command_call

    return match_command_call(tool_name, arguments, start)


def _hit_stage(rule: ToolPolicyRule) -> str:
    return FRESH_ASK_STAGE if rule.fresh_approval else _RULE_HIT_STAGE[rule.decision]


def _first_rule_hit(
    rules: tuple[ToolPolicyRule, ...],
    *,
    descriptor: Any,
    arguments: dict[str, Any],
    mode: str,
) -> ToolPolicyRule | None:
    first_fresh: ToolPolicyRule | None = None
    first_auto: ToolPolicyRule | None = None
    first_ask: ToolPolicyRule | None = None
    for rule in rules:
        if not _rule_matches(rule, descriptor=descriptor, arguments=arguments, mode=mode):
            continue
        start = _start_answer(rule, _descriptor_name(descriptor), arguments)
        if start == "no":
            continue
        if start == "unclear":
            first_fresh = first_fresh or replace(
                rule, decision=POLICY_DECISION_ASK, fresh_approval=True,
                reason=_UNCLEAR_COMMAND_REASON,
            )
            continue
        if rule.decision == POLICY_DECISION_DENY:
            return rule
        if rule.fresh_approval:
            first_fresh = first_fresh or rule
        elif rule.decision == POLICY_DECISION_AUTO and first_auto is None:
            first_auto = rule
        elif rule.decision == POLICY_DECISION_ASK and first_ask is None:
            first_ask = rule
    return first_fresh or first_auto or first_ask
