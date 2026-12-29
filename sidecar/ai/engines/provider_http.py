"""Shared HTTP service for provider engine API calls."""

from __future__ import annotations

import json
import logging
import re
import ssl
import threading
import urllib.parse
from contextlib import AbstractContextManager
from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import TYPE_CHECKING, Any

from sidecar.ai.config import read_environment_value
from sidecar.ai.engines.http_utils import (
    force_close_socket,
    register_cancel_callback,
)
from sidecar.ai.engines.http_utils import (
    raise_if_cancelled as _raise_if_cancelled_shared,
)
from sidecar.ai.engines.http_utils import (
    register_response_cancel_callback as _register_response_cancel_callback,
)
from sidecar.ai.error_codes import (
    CMP_CLOUD_CREDIT_LOW,
    CMP_CLOUD_HTTP_ERROR,
    CMP_CLOUD_NETWORK_ERROR,
    CMP_CLOUD_RATE_LIMITED,
    CMP_CLOUD_RESPONSE_PARSE,
)
from sidecar.runtime import diagnostics
from sidecar.runtime.bounded_io import BoundedIOError, iter_decoded_chunks
from sidecar.runtime.exact_secret_redaction import redact_exact_secrets

# httpx (~70 ms with the click/pygments its CLI module imports) loads on first
# client use, so the functions below import it locally, off sidecar startup.
if TYPE_CHECKING:
    import httpx

logger = logging.getLogger(__name__)


_DEFAULT_TIMEOUT_SECONDS = 30.0
_RATE_LIMIT_CODE = CMP_CLOUD_RATE_LIMITED
_NETWORK_ERROR_CODE = CMP_CLOUD_NETWORK_ERROR
_HTTP_ERROR_CODE = CMP_CLOUD_HTTP_ERROR
_RESPONSE_PARSE_ERROR_CODE = CMP_CLOUD_RESPONSE_PARSE
_RETRYABLE_HTTP_STATUS_CODES = {408, 409, 425, 429}
_HTTP_STATUS_TOO_MANY_REQUESTS = 429
_HTTP_STATUS_BAD_REQUEST = 400
_HTTP_STATUS_UNAUTHORIZED = 401
_HTTP_STATUS_FORBIDDEN = 403
_HTTP_STATUS_NOT_FOUND = 404
_HTTP_STATUS_INTERNAL_SERVER_ERROR = 500
_HTTP_STATUS_OVERLOADED = 529
_MAX_RETRY_AFTER_SECONDS = 32.0
_MAX_PROVIDER_RESPONSE_BYTES = 16 * 1024 * 1024
_PROVIDER_RESPONSE_CHUNK_BYTES = 64 * 1024
_SECRET_TOKEN_RE = re.compile(
    r"\b(?:sk|sk-proj|sk-ant|ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b"
    r"|\b(?:sk|sk-proj|sk-ant)-[A-Za-z0-9_-]{20,}\b"
)
_AUTH_VALUE_RE = re.compile(
    r"(?i)\b(bearer|api[_-]?key|x-api-key)\s*[:=]\s*([^\s,'\"]{8,})"
)
_SSL_ERROR_CODES = frozenset(
    {
        "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        "UNABLE_TO_GET_ISSUER_CERT",
        "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
        "CERT_SIGNATURE_FAILURE",
        "CERT_NOT_YET_VALID",
        "CERT_HAS_EXPIRED",
        "CERT_REVOKED",
        "CERT_REJECTED",
        "CERT_UNTRUSTED",
        "DEPTH_ZERO_SELF_SIGNED_CERT",
        "SELF_SIGNED_CERT_IN_CHAIN",
        "CERT_CHAIN_TOO_LONG",
        "PATH_LENGTH_EXCEEDED",
        "ERR_TLS_CERT_ALTNAME_INVALID",
        "HOSTNAME_MISMATCH",
        "ERR_TLS_HANDSHAKE_TIMEOUT",
        "ERR_SSL_WRONG_VERSION_NUMBER",
        "ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC",
    }
)


# httpx.Client() builds a fresh certifi SSL context per client, ~160 ms on
# Windows even for a plain-http loopback engine (P3-PERF-A: the per-turn Ollama
# catalog probe built two). One verified context, keyed by the CA overrides
# httpx itself honors, serves every provider client; SSLContext is safe to
# share across threads.
_SHARED_SSL_CONTEXTS: dict[tuple[str, str], ssl.SSLContext] = {}
_SHARED_SSL_CONTEXTS_LOCK = threading.Lock()


def _shared_ssl_context() -> ssl.SSLContext:
    import httpx
    key = (read_environment_value("SSL_CERT_FILE"), read_environment_value("SSL_CERT_DIR"))
    with _SHARED_SSL_CONTEXTS_LOCK:
        context = _SHARED_SSL_CONTEXTS.get(key)
        if context is None:
            context = httpx.create_ssl_context()
            _SHARED_SSL_CONTEXTS[key] = context
        return context


@dataclass(frozen=True)
class TransportErrorDetails:
    code: str
    message: str
    is_ssl_error: bool


class ProviderHttpError(RuntimeError):
    """Raised when a provider HTTP request fails."""

    def __init__(
        self,
        *,
        provider: str,
        status_code: int | None,
        code: str,
        message: str,
        retryable: bool,
        classification: str = "",
        body: Any = None,
        retry_after_seconds: float | None = None,
    ) -> None:
        super().__init__(message)
        self.provider = provider
        self.status_code = status_code
        self.code = code
        self.retryable = retryable
        self.classification = classification
        self.body = body
        self.retry_after_seconds = retry_after_seconds


_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1", "localhost"})


def is_idle_local_server(base_url: str, error: BaseException) -> bool:
    """True when nothing listens on a loopback server: it is not running, not failing.

    The managed llama-server stays down until a model is loaded when startup model
    loading is off, so its port refuses every probe. Callers log that at INFO; a
    slow answer, an auth or HTTP error, or a remote host stays a warning. Windows
    takes 2 s to refuse a loopback connection, so a connect that ran out of a
    shorter time is the same refusal. A server that
    should be up already warns through Electron's managed-initialize log.
    """
    import httpx

    if not isinstance(error, ProviderHttpError):
        return False
    refused = isinstance(error.__cause__, httpx.ConnectTimeout)
    if error.classification != "connection_error" and not refused:
        return False
    hostname = (urllib.parse.urlsplit(base_url).hostname or "").casefold()
    return hostname in _LOOPBACK_HOSTS


class ProviderHttpService:
    """HTTP service wrapper with typed error normalization."""

    def __init__(
        self,
        *,
        provider: str,
        base_url: str,
        headers: dict[str, str],
        timeout_seconds: float = _DEFAULT_TIMEOUT_SECONDS,
    ) -> None:
        import httpx

        # Lazy, like httpx: request_route stays off the sidecar startup import graph.
        from sidecar.ai.engines.request_route import is_localhost_name, is_loopback_ip_literal

        self._provider = provider
        # A loopback endpoint (a loopback literal, or the name localhost) never goes
        # through an environment proxy (HTTP_PROXY / ALL_PROXY): prompts, the bearer
        # key and per-request headers stay local. The route token stays literal-only.
        self._trust_env = not (
            is_loopback_ip_literal(base_url) or is_localhost_name(base_url)
        )
        self._client = httpx.Client(
            base_url=base_url.rstrip("/"),
            timeout=timeout_seconds,
            # Bodies are capped in bytes: ask for them uncompressed.
            headers={"accept-encoding": "identity", **headers},
            verify=_shared_ssl_context(),
            trust_env=self._trust_env,
        )

    @property
    def provider(self) -> str:
        return self._provider

    @property
    def base_url(self) -> str:
        return str(self._client.base_url)

    def close(self) -> None:
        self._client.close()

    def stream_response(
        self,
        method: str,
        path: str,
        *,
        json: dict[str, Any] | None = None,
        timeout: float | None = None,
        headers: dict[str, str] | None = None,
    ) -> AbstractContextManager[httpx.Response]:
        """Open a live response stream.

        Callers own status checks, error handling, and response consumption.
        ``headers`` are merged over the client's own for this one request.
        """
        kwargs: dict[str, Any] = {"json": json}
        if timeout is not None:
            kwargs["timeout"] = timeout
        if headers is not None:
            kwargs["headers"] = headers
        return self._client.stream(method, path, **kwargs)

    def get_json(
        self,
        path: str,
        *,
        query: dict[str, str] | None = None,
        cancel_handle: Any = None,
        timeout: float | None = None,
    ) -> dict[str, Any]:
        """GET JSON and parse the response using the shared provider transport policy.

        ``timeout`` overrides this service's configured client timeout for one
        call, mirroring :py:meth:`stream_response`. Health/probe calls need a
        much shorter bound than a generation request; without it, callers ended
        up hand-rolling a second HTTP client that bypassed the bounded-body,
        cancellation, and retry policy this service owns.
        """
        return self._request_json(
            "GET",
            path,
            payload=None,
            query=query,
            cancel_handle=cancel_handle,
            timeout=timeout,
        )

    def post_json(
        self,
        path: str,
        payload: dict[str, Any],
        *,
        query: dict[str, str] | None = None,
        cancel_handle: Any = None,
        timeout: float | None = None,
        headers: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        """POST JSON and parse the response. When ``cancel_handle`` is supplied,
        cancellation is honored during the bounded request. The handle is duck-typed:
        it only needs ``cancelled: bool`` and ``wait(timeout_seconds) -> bool``
        (True if cancelled).

        ``timeout`` overrides the configured client timeout for one call, and
        ``headers`` are merged over the client's own for that call.
        """
        return self._request_json(
            "POST",
            path,
            payload=payload,
            query=query,
            cancel_handle=cancel_handle,
            timeout=timeout,
            headers=headers,
        )

    def post_json_interruptible(
        self,
        path: str,
        payload: dict[str, Any],
        *,
        cancel_handle: Any,
        timeout: float | None = None,
        headers: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        """POST JSON over a one-shot connection that a cancel severs at any point.

        ``post_json`` can close a cancelled response only once its headers have
        arrived, and a non-streaming completion sends none until generation
        ends. This call opens a private connection (same base URL, headers,
        timeout and TLS policy) and the cancel force-closes its socket, so the
        server sees the disconnect even while it is still prefilling. The
        pooled client is never closed: an httpx.Client cannot be reopened.
        """
        import httpx
        _raise_if_cancelled(cancel_handle, self._provider)
        severer = _SocketSeverer()
        client = httpx.Client(
            base_url=self._client.base_url,
            timeout=self._client.timeout,
            headers=self._client.headers,
            verify=_shared_ssl_context(),
            trust_env=self._trust_env,
        )
        unregister_cancel = register_cancel_callback(cancel_handle, severer.sever)
        try:
            return self._request_json(
                "POST",
                path,
                payload=payload,
                query=None,
                cancel_handle=cancel_handle,
                timeout=timeout,
                client=client,
                extensions={"trace": severer.trace},
                headers=headers,
            )
        finally:
            unregister_cancel()
            client.close()

    def _request_json(
        self,
        method: str,
        path: str,
        *,
        payload: dict[str, Any] | None,
        query: dict[str, str] | None,
        cancel_handle: Any,
        timeout: float | None = None,
        client: httpx.Client | None = None,
        extensions: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        import httpx
        _raise_if_cancelled(cancel_handle, self._provider)
        try:
            response = self._send_bounded_response(
                method,
                path,
                payload=payload,
                query=query,
                cancel_handle=cancel_handle,
                timeout=timeout,
                client=client,
                extensions=extensions,
                headers=headers,
            )
        except (httpx.TimeoutException, httpx.TransportError) as error:
            _raise_if_cancelled(cancel_handle, self._provider)
            raise _transport_error(self._provider, error) from error

        if response.status_code >= _HTTP_STATUS_BAD_REQUEST:
            raise _response_error(self._provider, response)

        return _parse_success_json_object(response, provider=self._provider)

    def _send_bounded_response(
        self,
        method: str,
        path: str,
        *,
        payload: dict[str, Any] | None,
        query: dict[str, str] | None,
        cancel_handle: Any = None,
        timeout: float | None = None,
        client: httpx.Client | None = None,
        extensions: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> httpx.Response:
        import httpx
        request_kwargs: dict[str, Any] = {"params": query}
        if method != "GET":
            request_kwargs["json"] = payload
        if timeout is not None:
            request_kwargs["timeout"] = timeout
        if extensions is not None:
            request_kwargs["extensions"] = extensions
        if headers is not None:
            request_kwargs["headers"] = headers
        http_client = self._client if client is None else client
        try:
            _raise_if_cancelled(cancel_handle, self._provider)
            with http_client.stream(method, path, **request_kwargs) as response:
                unregister_cancel = _register_response_cancel_callback(
                    cancel_handle, response
                )
                try:
                    declared_length = _parse_content_length(response.headers)
                    if (
                        declared_length is not None
                        and declared_length > _MAX_PROVIDER_RESPONSE_BYTES
                    ):
                        raise BoundedIOError(
                            "declared provider response exceeds byte limit"
                        )
                    content = bytearray()
                    body = response.iter_raw(chunk_size=_PROVIDER_RESPONSE_CHUNK_BYTES)
                    for chunk in iter_decoded_chunks(
                        body, response.headers.get("content-encoding", "")
                    ):
                        if _cancel_requested(cancel_handle):
                            break
                        if len(content) + len(chunk) > _MAX_PROVIDER_RESPONSE_BYTES:
                            raise BoundedIOError("provider response exceeds byte limit")
                        content.extend(chunk)
                    response_headers = httpx.Headers(response.headers)
                    # The body below is already decoded.
                    response_headers.pop("content-encoding", None)
                    bounded_response = httpx.Response(
                        response.status_code,
                        headers=response_headers,
                        content=bytes(content),
                        request=response.request,
                        extensions=response.extensions,
                    )
                finally:
                    unregister_cancel()
            _raise_if_cancelled(cancel_handle, self._provider)
            return bounded_response
        except httpx.TransportError:
            _raise_if_cancelled(cancel_handle, self._provider)
            raise
        except BoundedIOError as error:
            logger.warning(
                "%s response exceeded the bounded HTTP transport contract",
                self._provider,
                extra={
                    "event": "ai.engines.provider_http.response_bounded",
                    "provider": self._provider,
                    "max_response_bytes": _MAX_PROVIDER_RESPONSE_BYTES,
                },
            )
            raise ProviderHttpError(
                provider=self._provider,
                status_code=None,
                code=_RESPONSE_PARSE_ERROR_CODE,
                message=f"{self._provider} response exceeded the byte limit",
                retryable=False,
                classification="response_too_large",
            ) from error

class _SocketSeverer:
    """Record a one-shot connection's sockets (httpcore trace) and close them on cancel."""

    _SOCKET_EVENTS = frozenset({"connection.connect_tcp.complete", "connection.start_tls.complete"})

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._sockets: list[Any] = []
        self._severed = False

    def trace(self, event: str, info: dict[str, Any]) -> None:
        if event not in self._SOCKET_EVENTS:
            return
        get_extra_info = getattr(info.get("return_value"), "get_extra_info", None)
        sock = get_extra_info("socket") if callable(get_extra_info) else None
        if sock is None:
            return
        with self._lock:
            self._sockets.append(sock)
            severed = self._severed
        if severed:  # The cancel ran while this connection was being opened.
            force_close_socket(sock)

    def sever(self) -> None:
        with self._lock:
            self._severed = True
            sockets = list(self._sockets)
        for sock in sockets:
            force_close_socket(sock)


def _raise_if_cancelled(cancel_handle: Any, provider: str) -> None:
    _raise_if_cancelled_shared(cancel_handle, message=f"{provider} request cancelled")


def _cancel_requested(cancel_handle: Any) -> bool:
    return bool(cancel_handle is not None and getattr(cancel_handle, "cancelled", False))


def _transport_error(provider: str, error: Exception) -> ProviderHttpError:
    import httpx
    if isinstance(error, httpx.TimeoutException):
        return ProviderHttpError(
            provider=provider,
            status_code=None,
            code=_NETWORK_ERROR_CODE,
            message=f"{provider} request timed out: {error}",
            retryable=True,
            classification="api_timeout",
        )

    details = _extract_transport_error_details(error)
    if details is not None and details.is_ssl_error:
        return ProviderHttpError(
            provider=provider,
            status_code=None,
            code=_NETWORK_ERROR_CODE,
            message=f"{provider} SSL connection failed: {details.message}",
            retryable=False,
            classification="ssl_cert_error",
        )

    return ProviderHttpError(
        provider=provider,
        status_code=None,
        code=_NETWORK_ERROR_CODE,
        message=f"{provider} request failed: {error}",
        retryable=True,
        classification="connection_error",
    )


def _response_error(provider: str, response: httpx.Response) -> ProviderHttpError:
    parsed_body = _sanitize_error_body(_parse_body(response))
    retry_after_seconds = _parse_retry_after_seconds(response)
    classification = _classify_http_response_error(response.status_code, parsed_body)

    if response.status_code == _HTTP_STATUS_TOO_MANY_REQUESTS:
        return ProviderHttpError(
            provider=provider,
            status_code=response.status_code,
            code=_RATE_LIMIT_CODE,
            message=f"{provider} request was rate limited",
            retryable=True,
            classification=classification,
            body=parsed_body,
            retry_after_seconds=retry_after_seconds,
        )

    retryable = (
        _is_retryable_http_status(response.status_code) or classification == "context_overflow"
    )
    return ProviderHttpError(
        provider=provider,
        status_code=response.status_code,
        code=CMP_CLOUD_CREDIT_LOW if classification == "credit_balance_low" else _HTTP_ERROR_CODE,
        message=f"{provider} request failed with status {response.status_code}",
        retryable=retryable,
        classification=classification,
        body=parsed_body,
        retry_after_seconds=retry_after_seconds,
    )


def _is_retryable_http_status(status_code: int) -> bool:
    return (
        status_code >= _HTTP_STATUS_INTERNAL_SERVER_ERROR
        or status_code in _RETRYABLE_HTTP_STATUS_CODES
        or status_code == _HTTP_STATUS_OVERLOADED
    )


def _parse_retry_after_seconds(response: httpx.Response) -> float | None:
    retry_after = str(response.headers.get("retry-after", "")).strip()
    if not retry_after:
        return None
    try:
        seconds = float(retry_after)
        if seconds < 0:
            return 0.0
        return seconds
    except ValueError:
        pass

    try:
        parsed_date = parsedate_to_datetime(retry_after)
    except (TypeError, ValueError):
        return None
    if parsed_date.tzinfo is None:
        parsed_date = parsed_date.replace(tzinfo=timezone.utc)
    delay_seconds = (parsed_date - datetime.now(timezone.utc)).total_seconds()
    if delay_seconds < 0:
        return 0.0
    return delay_seconds


def _parse_content_length(headers: httpx.Headers) -> int | None:
    raw_value = str(headers.get("content-length", "")).strip()
    if not raw_value:
        return None
    try:
        parsed = int(raw_value)
    except ValueError:
        return None
    return parsed if parsed >= 0 else None


def _parse_body(response: httpx.Response) -> Any:
    content_type = response.headers.get("content-type", "")
    if "application/json" in content_type.lower():
        try:
            return response.json()
        except json.JSONDecodeError:
            return {"raw_text": response.text}
    return {"raw_text": response.text}


def _sanitize_secret_text(value: str) -> str:
    from sidecar.ai.engines.request_route import redact_route_token

    sanitized = redact_route_token(redact_exact_secrets(value))
    sanitized = _SECRET_TOKEN_RE.sub("<redacted-token>", sanitized)
    return _AUTH_VALUE_RE.sub(lambda match: f"{match.group(1)}=<redacted-token>", sanitized)


def _sanitize_error_body(body: Any) -> Any:
    if isinstance(body, str):
        return _sanitize_secret_text(body)
    if isinstance(body, dict):
        return {
            key: "[redacted]" if diagnostics._is_sensitive_key(key) else _sanitize_error_body(value)
            for key, value in body.items()
        }
    if isinstance(body, list):
        return [_sanitize_error_body(value) for value in body]
    if isinstance(body, tuple):
        return tuple(_sanitize_error_body(value) for value in body)
    return body


def _parse_success_json_object(
    response: httpx.Response,
    *,
    provider: str,
) -> dict[str, Any]:
    content_type = response.headers.get("content-type", "")
    if "application/json" not in content_type.lower():
        raise ProviderHttpError(
            provider=provider,
            status_code=response.status_code,
            code=_RESPONSE_PARSE_ERROR_CODE,
            message=f"{provider} response content-type was not application/json",
            retryable=False,
            classification="response_parse",
            body=_sanitize_error_body({"raw_text": response.text}),
        )

    try:
        parsed = response.json()
    except json.JSONDecodeError as error:
        raise ProviderHttpError(
            provider=provider,
            status_code=response.status_code,
            code=_RESPONSE_PARSE_ERROR_CODE,
            message=f"{provider} response body contained invalid JSON",
            retryable=False,
            classification="response_parse",
            body=_sanitize_error_body({"raw_text": response.text}),
        ) from error

    if not isinstance(parsed, dict):
        raise ProviderHttpError(
            provider=provider,
            status_code=response.status_code,
            code=_RESPONSE_PARSE_ERROR_CODE,
            message=f"{provider} response body was not a JSON object",
            retryable=False,
            classification="response_parse",
            body=_sanitize_error_body(parsed),
        )
    return parsed


def _extract_transport_error_details(error: Exception) -> TransportErrorDetails | None:
    current: BaseException | None = error
    depth = 0
    while current is not None and depth < 5:
        code = getattr(current, "code", None)
        if isinstance(code, str) and code.strip():
            normalized = code.strip()
            return TransportErrorDetails(
                code=normalized,
                message=str(current),
                is_ssl_error=normalized in _SSL_ERROR_CODES,
            )
        current = getattr(current, "__cause__", None) or getattr(current, "__context__", None)
        depth += 1
    return None


def _classify_http_response_error(status_code: int, body: Any) -> str:
    message = _extract_error_message(body).lower()
    if status_code == _HTTP_STATUS_OVERLOADED or '"type":"overloaded_error"' in message:
        return "server_overload"
    if status_code == _HTTP_STATUS_TOO_MANY_REQUESTS:
        return "rate_limit"
    if _is_context_overflow_message(message):
        return "context_overflow"
    if _is_prompt_too_long_message(message):
        return "prompt_too_long"
    if status_code == _HTTP_STATUS_UNAUTHORIZED:
        return "invalid_api_key"
    if status_code == _HTTP_STATUS_FORBIDDEN:
        if "oauth token has been revoked" in message:
            return "invalid_api_key"
        if "api key" in message or "x-api-key" in message or "authentication" in message:
            return "invalid_api_key"
        return "client_error"
    if status_code == _HTTP_STATUS_NOT_FOUND and "model" in message:
        return "invalid_model"
    if status_code == _HTTP_STATUS_BAD_REQUEST:
        if "invalid model" in message or "model_not_found" in message:
            return "invalid_model"
        if "credit balance is too low" in message:
            return "credit_balance_low"
        if "x-api-key" in message or "api key" in message:
            return "invalid_api_key"
        return "client_error"
    if status_code == 408:
        return "api_timeout"
    if status_code >= _HTTP_STATUS_INTERNAL_SERVER_ERROR:
        return "server_error"
    return "client_error"


def _extract_error_message(body: Any) -> str:
    if isinstance(body, dict):
        raw_text = body.get("raw_text")
        if isinstance(raw_text, str) and raw_text.strip():
            return raw_text
        error = body.get("error")
        if isinstance(error, dict):
            nested = _extract_error_message(error)
            if nested:
                return nested
        message = body.get("message")
        if isinstance(message, str) and message.strip():
            return message.strip()
        error_type = body.get("type")
        if isinstance(error_type, str) and error_type.strip():
            return error_type.strip()
    if isinstance(body, list):
        for item in body:
            nested = _extract_error_message(item)
            if nested:
                return nested
    if isinstance(body, str):
        return body.strip()
    return ""


def _is_context_overflow_message(message: str) -> bool:
    return "input length and `max_tokens` exceed context limit" in message


def _is_prompt_too_long_message(message: str) -> bool:
    # Strata (row 200 S0b, recorded): "request exceeds the context window: prompt (N tokens)
    # leaves no room to answer in the context (M); requests are never truncated". It shortens
    # an oversized max_tokens itself, so this refusal always means the prompt is too long.
    return "prompt is too long" in message or "request exceeds the context window" in message


# ---------------------------------------------------------------------------
# Shared status policy, exposed for provider engines that build their own errors.
#
# A provider that hand-rolls its own status table silently drifts from this one --
# that is how ChatGPT ended up treating 408/409/425 as terminal while the shared
# policy considered them retryable. Engines should delegate here instead.
#
# Callers that scrub provider bodies (ChatGPT only lets `code` and `resets_at`
# escape a 429) MUST pass body=None to classify_http_response_error: it greps the
# raw provider message for phrases, so handing it an unscrubbed body would route
# provider text -- potentially token-bearing -- through a decision path.
# ---------------------------------------------------------------------------

is_retryable_http_status = _is_retryable_http_status
classify_http_response_error = _classify_http_response_error
parse_retry_after_seconds = _parse_retry_after_seconds

__all__ = [
    "ProviderHttpError",
    "ProviderHttpService",
    "classify_http_response_error",
    "is_retryable_http_status",
    "parse_retry_after_seconds",
]
