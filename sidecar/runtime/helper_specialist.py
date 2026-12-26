"""Row 257 Wave 5: the specialist a helper runs as, as Electron issued it for this request.

Electron decides which approved definition this is and what it may use
(``services/specialists/specialist-service.js``). This module only checks the shape of
what arrives; ``helper_request_context`` narrows the request with it. The parent's side is
the list of approved specialists a ``delegate`` task may name.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

_FIELDS = frozenset({
    "schema_version", "ref", "name", "instructions", "tools", "hidden_skills", "max_turns",
    "memory",
})
_MEMORY_FIELDS = frozenset({
    "origin", "specialist_id", "project_id", "scope", "definition_sha256", "resource_class",
    "capture",
})
_REF = re.compile(r"(?:builtin|project|personal)\.[a-z0-9][a-z0-9_-]{0,63}")
_PICK = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
_TOOL = re.compile(r"[A-Za-z0-9_.:-]{1,160}")
_SKILL = re.compile(r"[^\x00-\x1f\x7f]{1,256}")
_MAX_INSTRUCTION_BYTES = 24 * 1024
_MAX_TOOLS = 256
_MAX_HIDDEN_SKILLS = 1024
_MAX_TURNS = 200
_MAX_NAME_CHARS = 120
_MAX_OFFERED = 16
_MAX_DESCRIPTION_CHARS = 400
_MAX_MODEL_CHARS = 200
_OFFERED_FIELDS = {"name", "mode", "description", "model", "effort"}
# Always there and never shadowed (services/specialists/specialist-builtins.js).
BUILTIN_SPECIALISTS = frozenset({"explore", "plan", "general"})
CAPTURE_MODES = ("auto", "ask", "off")


@dataclass(frozen=True)
class RuntimeHelperMemory:
    """Where this specialist keeps its notes, and who is writing them. Trusted request facts."""

    origin: str
    specialist_id: str
    project_id: str
    scope: str
    definition_sha256: str
    resource_class: str
    capture: str


@dataclass(frozen=True)
class RuntimeHelperSpecialist:
    ref: str
    name: str
    instructions: str
    tools: tuple[str, ...]
    hidden_skills: tuple[str, ...]
    max_turns: int | None
    memory: RuntimeHelperMemory | None


@dataclass(frozen=True)
class OfferedSpecialist:
    """One approved specialist a parent turn may name in a ``delegate`` task."""

    name: str
    mode: str
    description: str
    model: str = ""
    effort: str = ""


def is_specialist_pick(value: Any) -> bool:
    return isinstance(value, str) and _PICK.fullmatch(value) is not None


def _names(value: Any, pattern: re.Pattern[str], limit: int) -> tuple[str, ...] | None:
    if not isinstance(value, list) or len(value) > limit or len(set(map(str, value))) != len(value):
        return None
    if not all(isinstance(item, str) and pattern.fullmatch(item) for item in value):
        return None
    return tuple(value)


def _memory(value: Any) -> RuntimeHelperMemory | None:
    """The namespace and author fields are checked again where they are used."""
    if value is None:
        return None
    if (
        not isinstance(value, dict) or set(value) != _MEMORY_FIELDS
        or not all(isinstance(item, str) for item in value.values())
        or value["capture"] not in CAPTURE_MODES
    ):
        raise ValueError("runtime_helper_specialist memory is malformed")
    return RuntimeHelperMemory(**value)


def runtime_helper_specialist(raw: Any) -> RuntimeHelperSpecialist | None:
    if raw is None:
        return None
    if not isinstance(raw, dict) or set(raw) != _FIELDS or type(raw["schema_version"]) is not int:
        raise ValueError("runtime_helper_specialist keys are malformed")
    tools = _names(raw["tools"], _TOOL, _MAX_TOOLS)
    hidden = _names(raw["hidden_skills"], _SKILL, _MAX_HIDDEN_SKILLS)
    ref, name, text, turns = raw["ref"], raw["name"], raw["instructions"], raw["max_turns"]
    if (
        raw["schema_version"] != 1
        or not isinstance(ref, str) or _REF.fullmatch(ref) is None
        or not isinstance(name, str) or not 0 < len(name) <= _MAX_NAME_CHARS
        or not isinstance(text, str) or not text.strip()
        or len(text.encode("utf-8")) > _MAX_INSTRUCTION_BYTES
        or not tools or hidden is None
        or (turns is not None and (type(turns) is not int or not 1 <= turns <= _MAX_TURNS))
    ):
        raise ValueError("runtime_helper_specialist fields are malformed")
    return RuntimeHelperSpecialist(
        ref=ref, name=name, instructions=text, tools=tools, hidden_skills=hidden,
        max_turns=turns, memory=_memory(raw["memory"]),
    )


def offered_specialists_from_params(
    params: dict[str, Any], helpers_enabled: bool,
) -> tuple[OfferedSpecialist, ...]:
    """Accept ``runtime_helpers_specialists``, which needs ``runtime_helpers_enabled``."""
    raw = params.get("runtime_helpers_specialists")
    if raw is None:
        return ()
    if not isinstance(raw, list) or not 0 < len(raw) <= _MAX_OFFERED:
        raise ValueError("runtime_helpers_specialists must be a short list")
    if not helpers_enabled:
        raise ValueError("runtime_helpers_specialists requires runtime_helpers_enabled")
    out = []
    for row in raw:
        if (
            not isinstance(row, dict) or set(row) != _OFFERED_FIELDS
            # Only shape: whether this chat may use them is the route resolver's answer.
            or not all(isinstance(row[key], str) and len(row[key]) <= _MAX_MODEL_CHARS
                       for key in ("model", "effort"))
            or not is_specialist_pick(row["name"]) or row["mode"] not in ("read", "write")
            or not isinstance(row["description"], str)
            or len(row["description"]) > _MAX_DESCRIPTION_CHARS
        ):
            raise ValueError("runtime_helpers_specialists row is malformed")
        out.append(OfferedSpecialist(**row))
    return tuple(out)


__all__ = [
    "OfferedSpecialist",
    "RuntimeHelperMemory",
    "RuntimeHelperSpecialist",
    "is_specialist_pick",
    "offered_specialists_from_params",
    "runtime_helper_specialist",
]
