# new-test-file: test_catalog.py is past the 600-line cap; these cases cover the lazy-Ollama boot
# (daemon down at boot, daemon version cached for the session, cache file written only on change).
from __future__ import annotations

import json

import pytest

from sidecar.ai.engines import catalog, ollama_catalog_cache
from sidecar.ai.engines.ollama_catalog_cache import forget_daemon_version
from sidecar.ai.engines.provider_http import ProviderHttpError

TAGS = {"models": [{"name": "qwen3.5:9b"}, {"name": "llama3.2"}]}


@pytest.fixture(autouse=True)
def _fresh_daemon_version_cache():
    forget_daemon_version()
    yield
    forget_daemon_version()


def _refused() -> ProviderHttpError:
    return ProviderHttpError(
        provider="ollama",
        status_code=None,
        code="CMP-CLOUD-1001",
        message="connection refused",
        retryable=True,
        classification="connection_error",
    )


class _Daemon:
    """A fake Ollama: counts the requests it answers, and can be switched off."""

    def __init__(self) -> None:
        self.up = True
        self.paths: list[str] = []
        self.tags = TAGS

    def get_json(self, service, path: str):
        del service
        if not self.up:
            raise _refused()
        self.paths.append(path)  # only requests the daemon answered
        return {"version": "0.12.6"} if path == "/api/version" else self.tags


def _install(monkeypatch, daemon: _Daemon) -> None:
    def _get_json(service, path: str):
        return daemon.get_json(service, path)

    monkeypatch.setattr(catalog.ProviderHttpService, "get_json", _get_json)
    monkeypatch.setattr(catalog.time, "sleep", lambda _seconds: None)


def test_daemon_version_is_read_once_per_daemon_session(tmp_path, monkeypatch) -> None:
    daemon = _Daemon()
    _install(monkeypatch, daemon)

    first = catalog.discover_ollama_models(state_root=str(tmp_path))
    second = catalog.discover_ollama_models(state_root=str(tmp_path))

    assert first.daemon_version == second.daemon_version == "0.12.6"
    assert daemon.paths.count("/api/version") == 1
    assert daemon.paths.count("/api/tags") == 2

    daemon.up = False
    catalog.discover_ollama_models(state_root=str(tmp_path), models_dir=str(tmp_path / "none"))
    daemon.up = True
    catalog.discover_ollama_models(state_root=str(tmp_path))

    # Unreachable in between: the daemon may have come back as another version.
    assert daemon.paths.count("/api/version") == 2


def test_cache_file_is_not_rewritten_when_the_tag_list_is_unchanged(tmp_path, monkeypatch) -> None:
    daemon = _Daemon()
    _install(monkeypatch, daemon)
    writes: list[object] = []
    real_write = ollama_catalog_cache.write_json_atomic

    def _counting_write(path, payload, *args, **kwargs):
        writes.append(path)
        return real_write(path, payload, *args, **kwargs)

    monkeypatch.setattr(ollama_catalog_cache, "write_json_atomic", _counting_write)

    catalog.discover_ollama_models(state_root=str(tmp_path))
    catalog.discover_ollama_models(state_root=str(tmp_path))
    assert len(writes) == 1

    daemon.tags = {"models": [{"name": "qwen3.5:9b"}]}
    catalog.discover_ollama_models(state_root=str(tmp_path))
    assert len(writes) == 2


def test_daemon_never_started_lists_the_cached_tags_without_waiting(tmp_path, monkeypatch) -> None:
    daemon = _Daemon()
    _install(monkeypatch, daemon)
    catalog.discover_ollama_models(state_root=str(tmp_path))  # an earlier session wrote the cache
    forget_daemon_version()
    daemon.up = False
    daemon.paths.clear()
    sleeps: list[float] = []
    monkeypatch.setattr(catalog.time, "sleep", sleeps.append)

    result = catalog.discover_ollama_models(state_root=str(tmp_path))

    assert result.available is True
    assert result.source == "cache"
    assert result.stale is True
    assert [entry["id"] if isinstance(entry, dict) else entry for entry in result.models] == [
        "qwen3.5:9b",
        "llama3.2",
    ]
    assert sleeps == [], "a refused loopback port is not retried"
    assert daemon.paths == [], "nothing answered: the cache served the list"


def test_corrupt_cache_with_no_daemon_lists_nothing_and_does_not_raise(
    tmp_path, monkeypatch
) -> None:
    daemon = _Daemon()
    daemon.up = False
    _install(monkeypatch, daemon)
    (tmp_path / "ollama-catalog.json").write_text("{not json", encoding="utf-8")

    result = catalog.discover_ollama_models(
        state_root=str(tmp_path), models_dir=str(tmp_path / "no-models")
    )

    assert result.available is False
    assert result.models == []


def test_unknown_cache_schema_with_no_daemon_lists_nothing(tmp_path, monkeypatch) -> None:
    daemon = _Daemon()
    daemon.up = False
    _install(monkeypatch, daemon)
    (tmp_path / "ollama-catalog.json").write_text(
        json.dumps({"schema_version": 99, "catalogs": []}), encoding="utf-8"
    )

    result = catalog.discover_ollama_models(
        state_root=str(tmp_path), models_dir=str(tmp_path / "no-models")
    )

    assert result.available is False
    assert result.models == []
