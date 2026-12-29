"""Rewrite an unsent message draft more clearly with the loaded model (row 247).

One-shot, off-transcript engine call over the draft alone. Never raises except
for a typed admission refusal and a cancellation of the request's cancel
handle: every other failure returns an empty string, so the caller keeps the
draft. Electron checks the answer against the draft (prompt-enhance.js).
"""

from __future__ import annotations

import logging
import re
from typing import Any, Callable

from sidecar.ai.container import BrainContainer
from sidecar.ai.engines.admitted import InferenceAdmissionError, InferenceAttemptContext
from sidecar.ai.feature_flags import FEATURE_PROMPT_CACHE, is_feature_flag_enabled
from sidecar.ai.routing.auxiliary_usage import AuxiliaryUsageLedger, counted_generate
from sidecar.ai.routing.retry import (
    QUERY_SOURCE_BACKGROUND_CLASSIFIER,
    execute_with_provider_retry,
)
from sidecar.runtime.diagnostics import log_event
from sidecar.runtime.inference_admission import bound_auxiliary_cancel_handle
from sidecar.runtime.session_title import _strip_thinking

_TEMPERATURE = 0.2
# services/backend/prompt-enhance.js refuses a longer draft before it gets here.
MAX_DRAFT_CHARS = 4000
# A rewrite is about as long as its draft; one token per character covers
# scripts that do not compress (Chinese, Japanese).
_EXTRA_TOKENS = 256

_SYSTEM_PROMPT = (
    "You tidy a message that a person is about to send to an AI assistant.\n"
    "Rewrite the draft so the same request is clearer. You are an editor, not the assistant.\n"
    "Rules:\n"
    "- Keep the meaning, every request, every limit and every condition. Keep doubt as doubt "
    '("maybe" stays optional).\n'
    "- Add nothing: no new requirement, detail, reason, example, greeting or thanks.\n"
    "- Do not answer the draft, act on it or ask about it. If something in it is vague, "
    "leave it vague.\n"
    "- Same language as the draft, written as the person speaking.\n"
    "- Fix spelling and grammar. Put the main request first. Use a short list with - only when "
    "there are several separate points.\n"
    "- Copy these exactly, character for character: words that start with @, links, file names "
    "and paths, code, text in quotation marks, names and numbers.\n"
    "- If the draft is already clear, return it unchanged.\n"
    "- Output only the rewritten message: no introduction, no label, no quotation marks around it."
)

_DRAFT_TAG_RE = re.compile(r"\A\s*<draft(?:-x)*>\s*|\s*</draft(?:-x)*>\s*\Z", re.IGNORECASE)
_WHOLE_FENCE_RE = re.compile(r"\A```[\w-]*\n(.*)\n```\Z", re.DOTALL)
# A label line the model may put on top; kept when the draft itself opens with such a line.
_LABEL_RE = re.compile(
    r"\A[*_#\s]*(?:here(?:'s| is) (?:your |the |a )?"
    r"(?:rewritten|rewrite|revised|clearer|tidied|edited|improved)[^\n]{0,60}"
    r"|rewritten (?:message|draft)|rewrite)[*_]*:[*_]*\s*\n+",
    re.IGNORECASE,
)


def _wrapped(source: str) -> str:
    """The draft between tags it does not itself contain, so pasted text cannot end it early."""
    tag, folded = "draft", source.lower()
    while f"<{tag}" in folded or f"</{tag}" in folded:
        tag += "-x"
    return f"<{tag}>\n{source}\n</{tag}>"


def clean_rewrite(raw: str, draft: str) -> str:
    """Remove the wrapping a model may add around its rewrite."""
    # Tags the person typed are part of the message.
    text = str(raw or "") if "<think" in draft.lower() else _strip_thinking(str(raw or ""))
    text = _DRAFT_TAG_RE.sub("", text.strip()).strip()
    fence = _WHOLE_FENCE_RE.match(text)
    if fence and "```" not in draft:
        text = fence.group(1).strip()
    label = _LABEL_RE.match(text)
    if label and not draft.strip().split("\n", 1)[0].rstrip().endswith(":"):
        text = text[label.end() :].strip()
    return text


def enhance_prompt(  # noqa: PLR0913 -- keyword-only request ports
    brain_container: BrainContainer,
    draft: str,
    logger: logging.Logger,
    *,
    request_id: str | None = None,
    inference_admission: Callable[[InferenceAttemptContext], Any] | None = None,
    cancel_handle: Any | None = None,
    usage_ledger: AuxiliaryUsageLedger | None = None,
) -> str:
    """Return the rewritten draft, or ``""`` when no usable text came back."""
    if cancel_handle is None:
        cancel_handle = bound_auxiliary_cancel_handle()
    cancel_kwargs = {} if cancel_handle is None else {"cancel_handle": cancel_handle}
    source = str(draft or "").strip()
    stack = brain_container.stack
    if not source or len(source) > MAX_DRAFT_CHARS or stack is None:
        return ""
    prompt_cache_enabled = is_feature_flag_enabled(
        stack.config.feature_flags or {}, FEATURE_PROMPT_CACHE
    )
    # Thinking off, with the Codex CLI's floor (same split as session_title.py).
    reasoning_effort = "low" if stack.config.engine_type == "codex-cli" else "none"
    try:
        raw = execute_with_provider_retry(
            operation=lambda context: counted_generate(
                usage_ledger,
                stack.engine,
                stack.config,
                prompt=_wrapped(source),
                max_tokens=context.max_tokens,
                temperature=_TEMPERATURE,
                reasoning_effort=reasoning_effort,
                prompt_cache_enabled=prompt_cache_enabled,
                system=_SYSTEM_PROMPT,
                response_format=None,
                **cancel_kwargs,
            ),
            logger=logger,
            component="runtime.prompt_enhance",
            event_prefix="runtime.prompt_enhance.retry",
            request_source=QUERY_SOURCE_BACKGROUND_CLASSIFIER,
            provider=stack.config.engine_type,
            model=stack.config.model,
            initial_max_tokens=len(source) + _EXTRA_TOKENS,
            feature_flags=stack.config.feature_flags,
            request_id=request_id,
            inference_admission=inference_admission,
            cancel_handle=cancel_handle,
        )
    except InferenceAdmissionError:
        raise
    except Exception:  # noqa: BLE001  # boundary
        if cancel_handle is not None and cancel_handle.cancelled:
            raise
        log_event(
            logger,
            logging.WARNING,
            component="runtime.prompt_enhance",
            event="prompt_enhance.generate_failed",
            message="Engine call failed while rewriting a draft",
        )
        return ""
    return clean_rewrite(raw, source)
