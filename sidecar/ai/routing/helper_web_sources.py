"""Which sites a reading helper may open with ``fetch_url`` (JB-619).

A helper reads many project files on its own and its web calls raise no card, so a line planted in
one of them could make it open ``https://attacker/?d=<what it read>``. It therefore opens only
sites that its task names or that a web result of this run brought up. A site it knows only from a
file, or from memory, it has to find with ``web_search`` first. The search service still sees each
query.

A page can repeat what is in its own address: ``https://known/search?q=attacker.example`` names the
attacker's site too. So a page brings up other sites only when its address was found as well, in the
task or in a web result, or is the front page of a site (JB-639).

A site can also send a visitor on to an address it was given: ``https://known/go?to=attacker``. An
address the helper was not led to may therefore redirect only to known sites (JB-660).
"""

from __future__ import annotations

import json
import re
import urllib.parse
from functools import partial
from typing import Any

from sidecar.ai.error_codes import CMP_TOOL_POLICY_DENIED
from sidecar.ai.tools.builtins.web_url_policy import limit_redirects
from sidecar.ai.tools.contracts import ToolExecutionFailure

_WEB_TOOLS = frozenset({"web_search", "fetch_url"})
# A host in running text: after a scheme, or a bare name such as docs.python.org.
_HOST = re.compile(
    r"https?://([^\s/:?#\"'<>()\[\]\\]+)"
    r"|(?<![a-z0-9.-])((?:[a-z0-9-]{1,63}\.){1,126}[a-z][a-z0-9-]{1,62})",
    re.IGNORECASE,
)
# The addresses of a search answer. The rest of it repeats the query, which the model writes itself.
_FOUND = re.compile(r'"url"\s*:\s*"([^"\\]*)"')
_ADDRESS = re.compile(r"https?://[^\s\"'<>\[\]\\]+", re.IGNORECASE)
_AFTER_ADDRESS = ")}.,;:!?*_`"  # what may stand behind one in running text, or belong to it
_MAX_AFTER = 4
_MAX_KNOWN = 8192  # hosts and addresses
_REFUSAL = (
    "a helper opens only sites that its task names or that web_search or a page it was led to "
    "brought up. {host} is not one of them, so search for it first, or name the address in your "
    "report"
)


def _bare(host: str) -> str:
    return host.lower().rstrip(".").removeprefix("www.")


def _hosts_in(text: object) -> set[str]:
    if not isinstance(text, str):
        return set()
    return {_bare(linked or named) for linked, named in _HOST.findall(text)}


def _address(url: str) -> str:
    """The same page always spelled one way."""
    scheme, _, rest = url.partition("#")[0].partition("://")
    host, slash, path = rest.partition("/")
    return f"{scheme.lower()}://{host.lower()}{slash}{path}".rstrip("/")


def _addresses_in(text: object) -> set[str]:
    found: set[str] = set()
    for url in _ADDRESS.findall(text) if isinstance(text, str) else ():
        for end in range(len(url), len(url) - _MAX_AFTER - 1, -1):
            found.add(_address(url[:end]))
            if url[end - 1] not in _AFTER_ADDRESS:
                break
    return found


def _was_found(url: str, known: set[str]) -> bool:
    """Whether the helper was led to *url*, so that nothing in it is the helper's own."""
    address = _address(url)
    _scheme, _, rest = address.partition("://")
    return address in known or not any(mark in rest for mark in "/?")


def _known_host(known: set[str], host: str) -> bool:
    return _bare(host) in known


def _requested(text: str) -> str:
    """The address a ``fetch_url`` answer was asked for, or '' when it cannot be read. Never found
    with a pattern: one that stops at an escape reads a longer address as a front page (JB-659)."""
    try:
        answer = json.loads(text)
    except ValueError:
        return ""
    url = answer.get("requested_url") if isinstance(answer, dict) else None
    return url if isinstance(url, str) else ""


def _known_in_task(messages: list[dict[str, Any]]) -> set[str]:
    """The hosts and addresses that the user's messages name."""
    found: set[str] = set()
    for message in messages:
        if message.get("role") != "user":
            continue
        content = message.get("content")
        parts = content if isinstance(content, list) else [content]
        for part in parts:
            text = part.get("text") if isinstance(part, dict) else part
            found |= _hosts_in(text) | _addresses_in(text)
    return found


def _applies(runtime: Any) -> bool:
    """Only to a helper that got the web from Electron, not to one the user wrote themself."""
    context = getattr(runtime, "request_context", None)
    return getattr(getattr(context, "runtime_helper", None), "web", False) is True


def require_known_site(runtime: Any, call: Any, messages: list[dict[str, Any]]) -> None:
    if call.tool_id != "fetch_url":
        return
    limit_redirects(None)
    if not _applies(runtime):
        return
    url = str((call.arguments or {}).get("url") or "").strip()
    try:
        host = _bare(urllib.parse.urlsplit(url).hostname or "")
    except ValueError:
        host = ""
    if not host:
        return  # the tool says what is wrong with it
    known = runtime.web_hosts = (runtime.web_hosts or set()) | _known_in_task(messages)
    if host in known:
        if not _was_found(url, known):
            limit_redirects(partial(_known_host, known))
        return
    raise ToolExecutionFailure(
        code=CMP_TOOL_POLICY_DENIED, message=_REFUSAL.format(host=host), retryable=False,
    )


def note_web_result(runtime: Any, result: Any) -> None:
    """Remember the sites a web result of this run names."""
    if str(result.tool_name or "") not in _WEB_TOOLS or not result.success or not _applies(runtime):
        return
    known = runtime.web_hosts = runtime.web_hosts or set()
    text = result.output if isinstance(result.output, str) else ""
    if result.tool_name == "web_search":
        text = " ".join(_FOUND.findall(text))
    else:
        fetched = _requested(text)
        if not fetched or not _was_found(fetched, known):
            return
    for name in _hosts_in(text) | _addresses_in(text):
        if len(known) >= _MAX_KNOWN:
            return
        known.add(name)


__all__ = ["note_web_result", "require_known_site"]
