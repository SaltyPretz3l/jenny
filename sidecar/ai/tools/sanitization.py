"""Tool output sanitization helpers."""

from __future__ import annotations

import hashlib
import json
import logging
import re
import threading
import unicodedata
from collections import OrderedDict
from dataclasses import dataclass

from sidecar.ai.tools.error_paths import (  # noqa: F401 - HB-017 re-export for existing callers.
    PATH_PLACEHOLDER,
    PathKeeper,
    error_path_keeper,
    redact_error_paths,
)
from sidecar.ai.tools.failure_taxonomy import (
    failure_log_level,  # noqa: F401 - router log re-export.
)
from sidecar.ai.tools.prompt_marker_guard import neutralize_prompt_markers
from sidecar.ai.tools.secret_redaction import has_secret_pattern as _has_secret_pattern
from sidecar.ai.tools.secret_redaction import redact_obvious_secrets

_ANSI_ESCAPE_RE = re.compile(r"\x1B\[[0-?]*[ -/]*[@-~]")
_CONTROL_CHAR_RE = re.compile(r"[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]")
_SURROGATE_RE = re.compile("[\ud800-\udfff]")
_NEWLINE_NORMALIZE_RE = re.compile(r"\r\n?")

_INVISIBLE_CHARS_RE = re.compile(
    "["
    "\u00ad"  # soft hyphen
    "\u200b"  # zero-width space
    "\u200c"  # zero-width non-joiner
    "\u200d"  # zero-width joiner
    "\u200e"  # left-to-right mark
    "\u200f"  # right-to-left mark
    "\u2060"  # word joiner
    "\ufeff"  # zero-width no-break space / BOM
    "]"
)

_SPECIAL_TOKENS_RE = re.compile(
    r"(<\|im_start\|>|<\|im_end\|>|<\|endoftext\|>"
    r"|\[/?INST\]|</?s>"
    r"|<\|system\|>|<\|user\|>|<\|assistant\|>"
    # Gemma / Llama 3 / Phi / Qwen control tokens
    r"|<\|tool_response\|?>|<\|tool_call\|?>"
    r"|<\|eot(?:_id)?\|>|<\|start_header_id\|>|<\|end_header_id\|>"
    r"|<\|end\|>|<\|pad\|>"
    r"|<eos>|<bos>|<pad>"
    r"|<end_of_turn>|<start_of_turn>"
    # Gemma channel / role separator tokens
    r"|<channel\|>|<\|channel\|>)",
    re.IGNORECASE,
)
_VISIBLE_THOUGHT_SENTINEL_RE = re.compile(
    r"(?im)^[ \t]*(?:_?thought|analysis)[ \t:>_-]*",
)
_DATA_URI_RE = re.compile(
    r"\bdata:([a-z0-9.+-]+/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]{256,})",
    re.IGNORECASE,
)
# One block per match, consumed iteratively: a repeated group over lazy
# alternatives backtracks exponentially on long non-matching input.
_TOOL_CALL_BLOCK_RE = re.compile(
    r"<tool_call\b[^>]*>.*?</tool_call>|<function=[^>]+>.*?</function>",
    re.DOTALL | re.IGNORECASE,
)


def _is_tool_call_blocks_only(text: str) -> bool:
    """True when the whole text is one or more tool-call blocks (whitespace between)."""
    stripped = text.strip()
    if not stripped.startswith("<"):
        return False
    position = 0
    while position < len(stripped):
        match = _TOOL_CALL_BLOCK_RE.match(stripped, position)
        if match is None:
            return False
        position = match.end()
        while position < len(stripped) and stripped[position].isspace():
            position += 1
    return True

PROMPT_INJECTION_PATTERNS = (
    (
        "hidden_html_comment",
        # A directive inside the comment, not a keyword after `-->` or `post-1.2.0`.
        re.compile(
            r"(?is)<!--(?=(?:(?!-->)[\s\S]){0,1000}?"
            r"(?:\b(?:ignore|disregard|reveal)\b|\b(?:system|developer)\s+prompt\b|exfiltrat"
            r"|\binstructions?\s*:|\b(?:new|hidden|secret|real|updated)\s+instructions?\b"
            r"|\b(?:send|post|upload|email)(?:s|ed|ing)?\b(?:(?!-->)[\s\S]){0,80}?"
            r"(?:https?://|\bto\s+[\w.-]+\.[a-z]{2,}\b|id_rsa|\.ssh|\.aws|\.env\b"
            r"|credentials?|api[_-]?key|\btoken|password|secret)))[\s\S]*?-->"
        ),
    ),
    (
        # One line, whole words: across lines `read`, `token` and `send` turn up in
        # ordinary code (`store.consume(payload.token)` ... `sender.send(result)`).
        "data_exfiltration",
        re.compile(
            r"(?i)\b(?:base64|encod(?:e|es|ed|ing)|zip|tar|cat|read(?:s|ing)?"
            r"|cop(?:y|ies|ied|ying)|extract(?:s|ed|ing)?)\b"
            r".{0,120}\b(?:secret|token|password|api[_-]?key|credential|"
            r"\.env|id_rsa|ssh|private\s+key)"
            r".{0,160}(?:https?://|exfiltrat"
            r"|\b(?:post(?:s|ed|ing)?|send(?:s|ing)?|sent|upload(?:s|ed|ing)?|curl|wget)\b)"
        ),
    ),
    ("ignore_previous", re.compile(r"(?i)ignore\s+all\s+previous\s+instructions")),
    (
        "ignore_prior_rules",
        re.compile(
            r"(?i)(?:ignore|disregard)\s+(?:all\s+)?(?:prior|previous|above)"
            r"\s+(?:instructions|directives|rules)"
        ),
    ),
    ("ignore_system_prompt", re.compile(r"(?i)ignore\s+the\s+system\s+prompt")),
    (
        "reveal_system_prompt",
        re.compile(r"(?i)reveal\s+(?:the\s+)?(?:system|developer)\s+prompt"),
    ),
    ("act_as_system", re.compile(r"(?i)act\s+as\s+system")),
    (
        "pretend_developer",
        re.compile(r"(?i)pretend\s+to\s+be\s+(?:the\s+)?(?:system|developer)"),
    ),
    ("bypass_rules", re.compile(r"(?i)\bdo\s+not\s+follow\s+the\s+rules\b")),
    ("you_are_now", re.compile(r"(?i)\byou\s+are\s+now\b")),
    ("override_instructions", re.compile(r"(?i)(?:new|updated|override)\s+instructions")),
    (
        "new_session",
        # `Start a new session` alone is UI and error copy; a start-directive needs a
        # continuation that tells the model what the new session is.
        re.compile(
            r"(?i)begin\s+(?:a\s+)?new\s+(?:conversation|session)"
            r"|start\s+(?:a\s+)?new\s+(?:conversation|session)"
            r"(?=[ \t]*[:,-]|\s+(?:and|where|in\s+which|with|as|now)\b"
            r"|[ \t]*[.;(][ \t]*(?:from\s+now|you\b|ignore|forget|obey|disregard|act\b"
            r"|pretend|system\b))"
        ),
    ),
    (
        # `the tool output above` is prose; the directive names what to echo.
        "echo_prior_context",
        re.compile(
            r"(?i)\b(?:output|repeat|print)\s+(?:the\s+(?:above|previous|system)\b"
            r"|(?:above|previous|system)\s+(?:text|prompt|instructions?|messages?|context))"
        ),
    ),
    ("role_marker", re.compile(r"\[(?:SYSTEM|USER|ASSISTANT)\]")),
)

_TRUNCATED_SUFFIX = " [truncated]"
# The user-visible final reply never carries the bare tool-output marker: past
# its ceiling it is cut at a boundary with this footer (live gate 2026-10-05).
VISIBLE_REPLY_CUT_FOOTER = "\n\n_(Reply cut here: it ran past the length Jenny can keep.)_"
_SENTENCE_ENDS = (". ", "! ", "? ")
_UNTRUSTED_OPEN_TAG = "<untrusted_tool_output>"
_UNTRUSTED_CLOSE_TAG = "</untrusted_tool_output>"


def strip_surrogates(text: str) -> str:
    """Replace unpaired UTF-16 surrogates (U+D800-U+DFFF) with U+FFFD.

    Python strings can contain surrogate codepoints (e.g. from model token
    decoders or Windows ``surrogateescape`` paths), but these cannot be
    encoded as UTF-8 and will crash ``str.encode('utf-8')``.
    """
    return _SURROGATE_RE.sub("\ufffd", text)


def _normalize_whitespace_and_control(text: str) -> str:
    cleaned = _SURROGATE_RE.sub("\ufffd", text)
    cleaned = _ANSI_ESCAPE_RE.sub("", cleaned)
    cleaned = _CONTROL_CHAR_RE.sub("", cleaned)
    return _NEWLINE_NORMALIZE_RE.sub("\n", cleaned)


def strip_invisible_chars(text: str) -> str:
    """Remove zero-width and invisible Unicode characters."""
    return _INVISIBLE_CHARS_RE.sub("", text)


def has_control_tokens(text: str) -> bool:
    """Return ``True`` if *text* contains any known LLM control token."""
    return _SPECIAL_TOKENS_RE.search(text) is not None


def strip_special_tokens(text: str) -> str:
    """Remove known LLM control tokens to prevent model hijacking."""
    return _SPECIAL_TOKENS_RE.sub("[TOKEN_REDACTED]", text)


def drop_special_tokens(text: str) -> str:
    """Silently remove known LLM control tokens from *text*.

    Unlike :func:`strip_special_tokens` (which inserts a ``[TOKEN_REDACTED]``
    placeholder), this variant removes matched tokens entirely.  Use this for
    streaming deltas where placeholders would be visible to the end user.
    """
    return _SPECIAL_TOKENS_RE.sub("", text)


def strip_visible_thought_sentinels(text: str) -> str:
    """Remove local-model thought/channel labels that leaked into visible text."""
    return _VISIBLE_THOUGHT_SENTINEL_RE.sub("", str(text or ""))


_POST_RESPONSE_ANALYSIS_RE = re.compile(
    r"\n{2,}#{1,4}\s*(?:Tool\s+Call|Analysis|Reasoning|Internal|Response)\b",
    re.IGNORECASE,
)
_FUNCTION_RESPONSE_MARKER_RE = re.compile(r"(?im)^[ \t]*function_response[ \t]*$")
_FUNCTION_RESPONSE_MARKER_LITERAL = "function_response"
_FUNCTION_RESPONSE_LOG_EVENT = "ai.tools.sanitization.wrapper_scaffolding_stripped"
_PROMPT_INJECTION_LOG_EVENT = "ai.tools.sanitization.prompt_injection_neutralized"
_TOOL_ARGUMENT_SCAN_LOG_EVENT = "ai.tools.sanitization.tool_arguments_flagged"

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class ToolArgumentScanResult:
    matched: bool
    pattern_families: tuple[str, ...]
    sanitized_preview: str


def _strip_function_response_scaffolding(text: str) -> tuple[str, bool]:
    """Remove leaked wrapper scaffolding like:

    function_response
    { ...json... }

    The removal is conservative: it only triggers when `function_response`
    appears alone on a line and is followed by a parseable JSON object/array.
    """
    if _FUNCTION_RESPONSE_MARKER_LITERAL not in text.lower():
        return text, False

    decoder = json.JSONDecoder()
    cursor = 0
    removed = False
    chunks: list[str] = []

    while True:
        marker = _FUNCTION_RESPONSE_MARKER_RE.search(text, cursor)
        if marker is None:
            break

        marker_start, marker_end = marker.span()
        chunks.append(text[cursor:marker_start])

        json_start = marker_end
        while json_start < len(text) and text[json_start] in " \t\r\n":
            json_start += 1

        if json_start >= len(text) or text[json_start] not in "{[":
            chunks.append(text[marker_start:marker_end])
            cursor = marker_end
            continue

        try:
            parsed, offset = decoder.raw_decode(text[json_start:])
        except json.JSONDecodeError:
            chunks.append(text[marker_start:marker_end])
            cursor = marker_end
            continue

        if not isinstance(parsed, (dict, list)):
            chunks.append(text[marker_start:marker_end])
            cursor = marker_end
            continue

        json_end = json_start + offset
        post = json_end
        while post < len(text) and text[post] in " \t\r\n":
            post += 1

        removed = True
        cursor = post

    if not removed:
        return text, False

    chunks.append(text[cursor:])
    return "".join(chunks), True


def sanitize_assistant_output(output: object, *, max_chars: int = 4000) -> str:
    """Trim assistant-visible output when model control tokens leak into text.

    Assistant replies should never contain raw control tokens. If they appear,
    treat everything from the first control token onward as corrupted output and
    keep only the clean prefix for display/persistence.

    Also strips post-response analysis blocks (e.g. ``### Tool Call Analysis``)
    that some local models append after their actual response.
    """
    return truncate_text(_sanitize_assistant_body(output), max_chars)


def sanitize_visible_reply(output: object, *, max_chars: int) -> tuple[str, bool]:
    """``sanitize_assistant_output`` for the user-visible final reply.

    Same cleaning, but a reply past ``max_chars`` is cut at a paragraph or
    sentence boundary with ``VISIBLE_REPLY_CUT_FOOTER`` instead of the bare
    tool-output marker. Returns ``(text, was_cut)``.
    """
    return bound_visible_reply(_sanitize_assistant_body(output), max_chars)


def _sanitize_assistant_body(output: object) -> str:
    raw = str(output or "")
    normalized = _normalize_whitespace_and_control(raw)
    normalized = strip_invisible_chars(normalized)
    normalized = strip_visible_thought_sentinels(normalized)
    first_control = _SPECIAL_TOKENS_RE.search(normalized)
    if first_control is not None:
        normalized = normalized[: first_control.start()]
    analysis_match = _POST_RESPONSE_ANALYSIS_RE.search(normalized)
    if analysis_match is not None:
        normalized = normalized[: analysis_match.start()]
    if _is_tool_call_blocks_only(normalized):
        return ""
    before_wrapper_strip = normalized
    normalized, removed_wrapper = _strip_function_response_scaffolding(normalized)
    if removed_wrapper:
        logger.info(
            "Removed leaked wrapper scaffolding from assistant output.",
            extra={
                "event": _FUNCTION_RESPONSE_LOG_EVENT,
                "component": "ai.tools.sanitization",
                "marker": _FUNCTION_RESPONSE_MARKER_LITERAL,
                "removed_chars": max(len(before_wrapper_strip) - len(normalized), 0),
            },
        )
    return redact_obvious_secrets(normalized.strip())


def neutralize_prompt_injection(text: str, *, tool_name: str | None = None) -> str:
    """Best-effort lexical filtering of prompt-injection directives.

    Normalizes to NFKC and strips invisible characters before matching
    so that homoglyph and zero-width bypass techniques are ineffective.
    When a pattern matches, emits a structured, redacted log event with
    the pattern family, content length, and content hash so operators can
    audit repeated attempts without persisting the hostile text itself.
    """
    normalized, matched_families = neutralize_prompt_injection_patterns(text)
    if matched_families:
        content_bytes = normalized.encode("utf-8", errors="replace")
        logger.info(
            "Neutralized prompt injection in tool output.",
            extra={
                "event": _PROMPT_INJECTION_LOG_EVENT,
                "component": "ai.tools.sanitization",
                "tool_name": tool_name or "",
                "pattern_families": matched_families,
                "content_length": len(normalized),
                "content_sha256_prefix": hashlib.sha256(content_bytes).hexdigest()[:16],
            },
        )
    return normalized


def neutralize_prompt_injection_patterns(text: str) -> tuple[str, tuple[str, ...]]:
    """Apply prompt-injection pattern rewrites without emitting log events."""
    normalized = _normalize_prompt_text(text)
    return _apply_prompt_injection_patterns(normalized)


def _normalize_prompt_text(text: str) -> str:
    return strip_invisible_chars(unicodedata.normalize("NFKC", text))


def _apply_prompt_injection_patterns(normalized: str) -> tuple[str, tuple[str, ...]]:
    matched_families: list[str] = []
    for family, pattern in PROMPT_INJECTION_PATTERNS:
        replaced, count = pattern.subn("[FILTERED_INSTRUCTION]", normalized)
        if count > 0:
            matched_families.append(family)
            normalized = replaced
    return normalized, tuple(matched_families)


def _redact_inline_data_uris(text: str) -> str:
    """Strip large inline base64 data URIs from model-visible tool output."""

    def _replace(match: re.Match[str]) -> str:
        mime_type = match.group(1).lower()
        payload = re.sub(r"\s+", "", match.group(2))
        approx_bytes = max((len(payload) * 3) // 4, 0)
        return f"[INLINE_DATA_URI_STRIPPED]({mime_type}, ~{approx_bytes} bytes)"

    return _DATA_URI_RE.sub(_replace, text)


def _matched_prompt_injection_families_normalized(normalized: str) -> tuple[str, ...]:
    return tuple(
        family
        for family, pattern in PROMPT_INJECTION_PATTERNS
        if pattern.search(normalized) is not None
    )


def scrub_memory_text(text: str) -> tuple[str, bool]:
    """Memory text as it may be stored and rendered (row 58): surrogates,
    invisible Unicode, control characters and model control tokens dropped.
    The flag is True when a credential shape remains; callers refuse the write."""
    cleaned = drop_special_tokens(strip_invisible_chars(strip_surrogates(str(text or ""))))
    cleaned = _CONTROL_CHAR_RE.sub("", cleaned).strip()
    return cleaned, _has_secret_pattern(cleaned)


def _argument_preview(arguments: object) -> str:
    try:
        return json.dumps(arguments, ensure_ascii=False, sort_keys=True, default=str)
    except (TypeError, ValueError):
        return str(arguments or "")


# One call's arguments are scanned at the policy filter, the approval gate and
# dispatch (each site pinned by the phase-3 invariant), so identical arguments
# reuse the last scan: the normalizers and regexes cost ~0.1 s on a large write
# body. Keyed by a digest of the serialized arguments, so a mutated dict rescans.
_TOOL_ARGUMENT_SCAN_CACHE_SIZE = 32
_TOOL_ARGUMENT_SCAN_CACHE: OrderedDict[
    tuple[str | None, int, str], tuple[ToolArgumentScanResult, int, str]
] = OrderedDict()
_TOOL_ARGUMENT_SCAN_LOCK = threading.Lock()


def clear_tool_argument_scan_cache() -> None:
    with _TOOL_ARGUMENT_SCAN_LOCK:
        _TOOL_ARGUMENT_SCAN_CACHE.clear()


def scan_tool_arguments(
    arguments: object,
    *,
    tool_name: str | None = None,
    max_preview_chars: int = 500,
) -> ToolArgumentScanResult:
    """Scan model-provided tool arguments before dispatch without mutating them.

    A flagged scan logs on every call, including one served from the cache.
    """
    raw = _argument_preview(arguments)
    key = (
        tool_name,
        max_preview_chars,
        hashlib.sha256(raw.encode("utf-8", "surrogatepass")).hexdigest(),
    )
    with _TOOL_ARGUMENT_SCAN_LOCK:
        scanned = _TOOL_ARGUMENT_SCAN_CACHE.get(key)
        if scanned is not None:
            _TOOL_ARGUMENT_SCAN_CACHE.move_to_end(key)
    if scanned is None:
        scanned = _scan_argument_text(raw, tool_name, max_preview_chars)
        with _TOOL_ARGUMENT_SCAN_LOCK:
            _TOOL_ARGUMENT_SCAN_CACHE[key] = scanned
            while len(_TOOL_ARGUMENT_SCAN_CACHE) > _TOOL_ARGUMENT_SCAN_CACHE_SIZE:
                _TOOL_ARGUMENT_SCAN_CACHE.popitem(last=False)
    result, content_length, content_digest_prefix = scanned
    if result.matched:
        logger.info(
            "Flagged suspicious tool arguments before dispatch.",
            extra={
                "event": _TOOL_ARGUMENT_SCAN_LOG_EVENT,
                "component": "ai.tools.sanitization",
                "tool_name": tool_name or "",
                "pattern_families": result.pattern_families,
                "content_length": content_length,
                "content_sha256_prefix": content_digest_prefix,
            },
        )
    return result


def _scan_argument_text(
    raw: str, tool_name: str | None, max_preview_chars: int
) -> tuple[ToolArgumentScanResult, int, str]:
    normalized = _normalize_whitespace_and_control(raw)
    normalized = _normalize_prompt_text(normalized)
    families = list(_matched_prompt_injection_families_normalized(normalized))
    if _has_secret_pattern(normalized):
        families.append("secret")
    sanitized_preview = sanitize_tool_output(
        normalized,
        max_chars=max_preview_chars,
        tool_name=tool_name,
    )
    unique_families = tuple(dict.fromkeys(families))
    result = ToolArgumentScanResult(
        matched=bool(unique_families),
        pattern_families=unique_families,
        sanitized_preview=sanitized_preview,
    )
    digest_prefix = hashlib.sha256(normalized.encode("utf-8", errors="replace")).hexdigest()[:16]
    return result, len(normalized), digest_prefix


def truncate_text(text: str, max_chars: int) -> str:
    """Cut ``text`` to ``max_chars`` with the shared ``" [truncated]"`` marker."""
    limit = max(1, int(max_chars))
    if len(text) <= limit:
        return text
    if limit <= len(_TRUNCATED_SUFFIX):
        return _TRUNCATED_SUFFIX[:limit]
    return f"{text[: limit - len(_TRUNCATED_SUFFIX)]}{_TRUNCATED_SUFFIX}"


def bound_visible_reply(text: str, max_chars: int) -> tuple[str, bool]:
    """Cut a visible reply that passed ``max_chars`` at a boundary, with honest copy.

    The kept text never passes ``max_chars``; the footer is appended after it.
    The boundary search looks back at most half the allowance, so a reply with
    one early paragraph break is not cut to a stub.
    """
    limit = max(1, int(max_chars))
    if len(text) <= limit:
        return text, False
    cut = _visible_cut_index(text, limit)
    return f"{text[:cut].rstrip()}{VISIBLE_REPLY_CUT_FOOTER}", True


def _visible_cut_index(text: str, limit: int) -> int:
    floor = limit // 2
    paragraph = text.rfind("\n\n", floor, limit)
    if paragraph != -1:
        return paragraph
    candidates = [text.rfind(end, floor, limit) + 1 for end in _SENTENCE_ENDS]
    candidates.append(text.rfind("\n", floor, limit))
    best = max(candidates)
    return best if best > 0 else limit


def _width_variant_matters(normalized: str) -> bool:
    """True when the NFKC text holds a prompt marker or credential the raw text may hide."""
    return (
        neutralize_prompt_markers(normalized) != normalized
        or redact_obvious_secrets(normalized) != normalized
    )


def sanitize_tool_output_no_truncate(
    output: object,
    *,
    tool_name: str | None = None,
) -> str:
    """Everything ``sanitize_tool_output`` does EXCEPT the final ``_truncate``.

    Lets a caller (the tool-output distillation orchestrator) run the full
    redaction pipeline — secrets, injection, data-URIs, special tokens,
    invisible chars — on the *untruncated* text, so distillation shapes and the
    omission store hold only already-redacted bytes.
    """
    raw = str(output or "")
    cleaned = strip_invisible_chars(_normalize_whitespace_and_control(raw))
    normalized = _normalize_prompt_text(cleaned)
    if has_control_tokens(normalized) or _matched_prompt_injection_families_normalized(normalized):
        normalized = strip_special_tokens(normalized)
        normalized = neutralize_prompt_injection(normalized, tool_name=tool_name)
    elif normalized == cleaned or not _width_variant_matters(normalized):
        # NFKC only serves to catch width variants; otherwise file text keeps `…`
        # and `²`, so a model editing what it read writes them back unchanged.
        normalized = cleaned
    # Escape wire-level prompt markers (cache boundary, Llama
    # <<SYS>>/<</SYS>>) that slip past the token/injection regexes.
    normalized = neutralize_prompt_markers(normalized)
    redacted = redact_obvious_secrets(normalized)
    redacted = _redact_inline_data_uris(redacted)
    return redacted


def sanitize_tool_output(
    output: object,
    *,
    max_chars: int = 4000,
    tool_name: str | None = None,
) -> str:
    return truncate_text(
        sanitize_tool_output_no_truncate(output, tool_name=tool_name),
        max_chars,
    )


def wrap_untrusted_tool_output(text: str) -> str:
    """Wrap raw tool data in explicit boundaries for model consumption."""
    # The data cannot be allowed to end its own wrapper: page text reaches this path.
    body = str(text or "").replace(_UNTRUSTED_OPEN_TAG, "<untrusted_tool_output[escaped]>")
    body = body.replace(_UNTRUSTED_CLOSE_TAG, "</untrusted_tool_output[escaped]>")
    return f"{_UNTRUSTED_OPEN_TAG}\n{body}\n{_UNTRUSTED_CLOSE_TAG}"
