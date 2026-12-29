from __future__ import annotations

import gzip
import ssl

import certifi
import httpx
import pytest

from sidecar.ai.engines.provider_http import ProviderHttpError, ProviderHttpService
from sidecar.runtime.bounded_io import DEFAULT_READ_CHUNK_BYTES, iter_decoded_chunks
from sidecar.runtime.chat_models import TerminalChatStateError
from sidecar.runtime.multiplexer import TurnCancellationHandle


def _response(
    status_code: int,
    *,
    text: str,
    content_type: str,
) -> httpx.Response:
    request = httpx.Request("POST", "https://example.test/chat/completions")
    return httpx.Response(
        status_code,
        request=request,
        headers={"content-type": content_type},
        text=text,
    )


def test_post_json_rejects_non_json_success_body(monkeypatch: pytest.MonkeyPatch) -> None:
    service = ProviderHttpService(
        provider="openai",
        base_url="https://example.test",
        headers={},
    )
    try:
        monkeypatch.setattr(
            service,
            "_send_bounded_response",
            lambda *_args, **_kwargs: _response(
                200,
                text="plain text",
                content_type="text/plain",
            ),
        )

        with pytest.raises(ProviderHttpError, match="content-type") as exc_info:
            service.post_json("/chat/completions", {"model": "gpt-4.1"})

        assert exc_info.value.classification == "response_parse"
        assert exc_info.value.retryable is False
    finally:
        service.close()


def test_post_json_rejects_invalid_json_success_body(monkeypatch: pytest.MonkeyPatch) -> None:
    service = ProviderHttpService(
        provider="openai",
        base_url="https://example.test",
        headers={},
    )
    try:
        monkeypatch.setattr(
            service,
            "_send_bounded_response",
            lambda *_args, **_kwargs: _response(
                200,
                text="{not-json",
                content_type="application/json",
            ),
        )

        with pytest.raises(ProviderHttpError, match="invalid JSON") as exc_info:
            service.post_json("/chat/completions", {"model": "gpt-4.1"})

        assert exc_info.value.classification == "response_parse"
        assert exc_info.value.retryable is False
    finally:
        service.close()


def test_post_json_accepts_valid_json_object(monkeypatch: pytest.MonkeyPatch) -> None:
    service = ProviderHttpService(
        provider="openai",
        base_url="https://example.test",
        headers={},
    )
    try:
        monkeypatch.setattr(
            service,
            "_send_bounded_response",
            lambda *_args, **_kwargs: _response(
                200,
                text='{"choices":[{"message":{"content":"ok"}}]}',
                content_type="application/json",
            ),
        )

        body = service.post_json("/chat/completions", {"model": "gpt-4.1"})
        assert body["choices"][0]["message"]["content"] == "ok"
    finally:
        service.close()


def test_get_json_accepts_valid_json_object(monkeypatch: pytest.MonkeyPatch) -> None:
    service = ProviderHttpService(
        provider="ollama",
        base_url="https://example.test",
        headers={},
    )
    try:
        monkeypatch.setattr(
            service,
            "_send_bounded_response",
            lambda *_args, **_kwargs: _response(
                200,
                text='{"models":[{"name":"qwen3.5:9b"}]}',
                content_type="application/json",
            ),
        )

        body = service.get_json("/api/tags")
        assert body["models"][0]["name"] == "qwen3.5:9b"
    finally:
        service.close()


def test_post_json_marks_overload_retryable_with_classification(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = ProviderHttpService(
        provider="openai",
        base_url="https://example.test",
        headers={},
    )
    try:
        monkeypatch.setattr(
            service,
            "_send_bounded_response",
            lambda *_args, **_kwargs: _response(
                529,
                text='{"error":{"message":"overloaded","type":"overloaded_error"}}',
                content_type="application/json",
            ),
        )

        with pytest.raises(ProviderHttpError) as exc_info:
            service.post_json("/chat/completions", {"model": "gpt-4.1"})

        assert exc_info.value.status_code == 529
        assert exc_info.value.retryable is True
        assert exc_info.value.classification == "server_overload"
        assert exc_info.value.code == "CMP-CLOUD-1003"
    finally:
        service.close()


def test_post_json_classifies_invalid_model_as_non_retryable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = ProviderHttpService(
        provider="openai",
        base_url="https://example.test",
        headers={},
    )
    try:
        monkeypatch.setattr(
            service,
            "_send_bounded_response",
            lambda *_args, **_kwargs: _response(
                400,
                text='{"error":{"message":"invalid model name: nope"}}',
                content_type="application/json",
            ),
        )

        with pytest.raises(ProviderHttpError) as exc_info:
            service.post_json("/chat/completions", {"model": "nope"})

        assert exc_info.value.classification == "invalid_model"
        assert exc_info.value.retryable is False
    finally:
        service.close()


def test_post_json_credit_balance_message_is_out_of_credit_not_retryable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = ProviderHttpService(
        provider="anthropic",
        base_url="https://example.test",
        headers={},
    )
    try:
        monkeypatch.setattr(
            service,
            "_send_bounded_response",
            lambda *_args, **_kwargs: _response(
                400,
                text=(
                    '{"type":"error","error":{"type":"invalid_request_error",'
                    '"message":"Your credit balance is too low to access the Anthropic API."}}'
                ),
                content_type="application/json",
            ),
        )

        with pytest.raises(ProviderHttpError) as exc_info:
            service.post_json("/v1/messages", {"model": "claude-test"})

        assert exc_info.value.classification == "credit_balance_low"
        assert exc_info.value.code == "CMP-CLOUD-1005"
        assert exc_info.value.retryable is False
    finally:
        service.close()


def test_post_json_redacts_tokens_from_error_body(monkeypatch: pytest.MonkeyPatch) -> None:
    leaked_token = "sk-" + ("a" * 40)
    service = ProviderHttpService(
        provider="openai",
        base_url="https://example.test",
        headers={},
    )
    try:
        monkeypatch.setattr(
            service,
            "_send_bounded_response",
            lambda *_args, **_kwargs: _response(
                401,
                text=f'{{"error":{{"message":"bad token {leaked_token}"}}}}',
                content_type="application/json",
            ),
        )

        with pytest.raises(ProviderHttpError) as exc_info:
            service.post_json("/chat/completions", {"model": "gpt-4.1"})

        assert exc_info.value.classification == "invalid_api_key"
        assert leaked_token not in str(exc_info.value.body)
        assert "<redacted-token>" in str(exc_info.value.body)
    finally:
        service.close()


def test_post_json_redacts_opaque_secrets_under_sensitive_keys(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = ProviderHttpService(
        provider="openai",
        base_url="https://example.test",
        headers={},
    )
    try:
        monkeypatch.setattr(
            service,
            "_send_bounded_response",
            lambda *_args, **_kwargs: _response(
                401,
                text=(
                    '{"api_key":"opaque-key-value","nested":'
                    '{"authorization":"Bearer opaque-auth","items":'
                    '[{"password":"opaque-password"},{"cookie":"opaque-cookie"}]}}'
                ),
                content_type="application/json",
            ),
        )

        with pytest.raises(ProviderHttpError) as exc_info:
            service.post_json("/chat/completions", {"model": "gpt-4.1"})

        rendered_body = str(exc_info.value.body)
        for secret in (
            "opaque-key-value",
            "opaque-auth",
            "opaque-password",
            "opaque-cookie",
        ):
            assert secret not in rendered_body
    finally:
        service.close()


def test_post_json_marks_timeout_transport_error_as_retryable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = ProviderHttpService(
        provider="openai",
        base_url="https://example.test",
        headers={},
    )
    try:

        def _raise_timeout(*_args, **_kwargs):
            raise httpx.ReadTimeout("request timed out")

        monkeypatch.setattr(service, "_send_bounded_response", _raise_timeout)

        with pytest.raises(ProviderHttpError) as exc_info:
            service.post_json("/chat/completions", {"model": "gpt-4.1"})

        assert exc_info.value.classification == "api_timeout"
        assert exc_info.value.retryable is True
    finally:
        service.close()


def test_provider_transport_rejects_oversized_declared_response() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            request=request,
            headers={
                "content-type": "application/json",
                "content-length": str((16 * 1024 * 1024) + 1),
            },
            content=b"{}",
        )

    service = ProviderHttpService(
        provider="openai",
        base_url="https://example.test",
        headers={},
    )
    service._client.close()
    service._client = httpx.Client(
        base_url="https://example.test",
        transport=httpx.MockTransport(handler),
    )
    try:
        with pytest.raises(ProviderHttpError) as exc_info:
            service.post_json("/chat/completions", {"model": "gpt-4.1"})

        assert exc_info.value.classification == "response_too_large"
        assert exc_info.value.retryable is False
    finally:
        service.close()


def test_provider_transport_closes_stream_and_propagates_terminal_cancellation() -> None:
    cancel_handle = TurnCancellationHandle(request_id="req-provider-cancel")

    class _CancellingStream(httpx.SyncByteStream):
        closed = False

        def __iter__(self):
            cancel_handle.cancel(reason="test_cancel")
            yield b'{"ok":true}'

        def close(self) -> None:
            self.closed = True

    stream = _CancellingStream()

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            request=request,
            headers={"content-type": "application/json"},
            stream=stream,
        )

    service = ProviderHttpService(
        provider="openai",
        base_url="https://example.test",
        headers={},
    )
    service._client.close()
    service._client = httpx.Client(
        base_url="https://example.test",
        transport=httpx.MockTransport(handler),
    )
    try:
        with pytest.raises(TerminalChatStateError):
            service.post_json(
                "/chat/completions",
                {"model": "gpt-4.1"},
                cancel_handle=cancel_handle,
            )
        assert stream.closed is True
    finally:
        service.close()


def _client_ssl_context(service: ProviderHttpService) -> ssl.SSLContext:
    return service._client._transport._pool._ssl_context


def test_services_share_one_verified_ssl_context(monkeypatch: pytest.MonkeyPatch) -> None:
    # P3-PERF-A: each httpx.Client built its own certifi SSL context (~160 ms on
    # Windows), and the per-turn Ollama catalog probe built two plain-http
    # clients. One verified context now serves every provider client.
    built: list[ssl.SSLContext] = []
    original = ssl.create_default_context

    def counting(*args: object, **kwargs: object) -> ssl.SSLContext:
        context = original(*args, **kwargs)
        built.append(context)
        return context

    monkeypatch.setattr(ssl, "create_default_context", counting)
    services = [
        ProviderHttpService(provider="ollama", base_url="http://127.0.0.1:11434", headers={})
        for _ in range(3)
    ]
    try:
        contexts = {id(_client_ssl_context(service)) for service in services}
        assert len(built) <= 1
        assert len(contexts) == 1
        context = _client_ssl_context(services[0])
        assert context.verify_mode == ssl.CERT_REQUIRED
        assert context.check_hostname is True
    finally:
        for service in services:
            service.close()


def test_ssl_cert_file_override_gets_its_own_context(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("SSL_CERT_FILE", raising=False)
    monkeypatch.delenv("SSL_CERT_DIR", raising=False)
    default = ProviderHttpService(provider="openai", base_url="https://example.test", headers={})
    monkeypatch.setenv("SSL_CERT_FILE", certifi.where())
    overridden = ProviderHttpService(provider="openai", base_url="https://example.test", headers={})
    try:
        assert _client_ssl_context(default) is not _client_ssl_context(overridden)
        assert _client_ssl_context(overridden).verify_mode == ssl.CERT_REQUIRED
    finally:
        default.close()
        overridden.close()


@pytest.mark.parametrize("coding", ["gzip", "br"])
def test_a_compressed_response_is_capped_by_its_decoded_size(coding: str) -> None:
    # 32 MiB of zeros is about 32 KB of gzip: the cap must count what it expands to.
    body = gzip.compress(b"\0" * (32 * 1024 * 1024))
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.headers["accept-encoding"])
        headers = {"content-type": "application/json", "content-encoding": coding}
        return httpx.Response(200, request=request, headers=headers, content=iter([body]))

    service = ProviderHttpService(provider="openai", base_url="https://example.test", headers={})
    service._client._transport = httpx.MockTransport(handler)
    try:
        with pytest.raises(ProviderHttpError) as exc_info:
            service.post_json("/chat/completions", {"model": "gpt-4.1"})
        assert exc_info.value.classification == "response_too_large"
        assert seen == ["identity"]
    finally:
        service.close()


def test_a_small_compressed_response_is_still_read() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        headers = {"content-type": "application/json", "content-encoding": "gzip"}
        body = gzip.compress(b'{"ok": true}')
        return httpx.Response(200, request=request, headers=headers, content=iter([body]))

    service = ProviderHttpService(provider="openai", base_url="https://example.test", headers={})
    service._client._transport = httpx.MockTransport(handler)
    try:
        assert service.post_json("/chat/completions", {"model": "gpt-4.1"}) == {"ok": True}
    finally:
        service.close()


def test_decoding_yields_bounded_pieces_and_stops_when_the_reader_does() -> None:
    size = 8 * 1024 * 1024
    chunks = iter([gzip.compress(b"\0" * size), b"never reached"])
    decoded = iter_decoded_chunks(chunks, "gzip")

    first = next(decoded)

    assert 0 < len(first) <= DEFAULT_READ_CHUNK_BYTES
    assert len(first) + sum(len(piece) for piece in decoded) == size
    assert next(chunks) == b"never reached"


def test_a_bare_deflate_body_is_decoded() -> None:
    import zlib

    packer = zlib.compressobj(wbits=-zlib.MAX_WBITS)
    bare = packer.compress(b"hello " * 50) + packer.flush()

    for body in (bare, zlib.compress(b"hello " * 50)):
        chunks = [b"", body[:1], body[1:]] if body is not bare else [body]
        assert b"".join(iter_decoded_chunks(chunks, "deflate")) == b"hello " * 50
