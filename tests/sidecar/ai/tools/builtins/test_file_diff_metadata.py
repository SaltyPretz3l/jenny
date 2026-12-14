from __future__ import annotations

import logging
import re
from pathlib import Path

import pytest

from sidecar.ai.tools.builtins import edit_file as edit_module
from sidecar.ai.tools.builtins import file_state as file_state_module
from sidecar.ai.tools.builtins import filesystem as filesystem_module
from sidecar.ai.tools.builtins import settings as tool_settings
from sidecar.ai.tools.builtins import structured_diff as structured_diff_module
from sidecar.ai.tools.workspace import WorkspaceGuard
from tests.sidecar._platform_skips import make_dir_link, requires_file_symlinks


def _guard(tmp_path: Path, snapshot_root: Path | None = None) -> WorkspaceGuard:
    return WorkspaceGuard(
        str(tmp_path),
        pre_change_snapshot_root=str(snapshot_root) if snapshot_root else None,
    )


def _full_read_snapshot(tmp_path: Path, relative_path: str) -> dict[str, object]:
    result = filesystem_module.read_file_tool({"path": relative_path}, _guard(tmp_path))
    assert result.success is True
    snapshot = result.metadata.get("read_snapshot")
    assert isinstance(snapshot, dict)
    return snapshot


@pytest.fixture(autouse=True)
def _reset_filesystem_config(monkeypatch: pytest.MonkeyPatch) -> None:
    filesystem_module.configure_filesystem_tools(None)
    yield
    filesystem_module.configure_filesystem_tools(None)
    monkeypatch.undo()


def test_write_file_new_file_attaches_created_diff(tmp_path: Path) -> None:
    result = filesystem_module.write_file_tool(
        {"path": "notes.txt", "content": "hello\n"},
        _guard(tmp_path),
    )

    assert result.success is True
    assert result.metadata["changed"] is True
    diff = result.metadata["diff"]
    assert diff["status"] == "created"
    assert diff["review_state"] == "full"
    assert diff["body_kind"] == "inline_hunks"
    assert diff["additions"] == 1
    assert diff["deletions"] == 0
    assert diff["before_hash"] is None
    assert re.fullmatch(r"sha256:[a-f0-9]{64}", str(diff["after_hash"]))
    assert diff["hunks"][0]["lines"] == ["+hello"]


def test_write_file_existing_overwrite_attaches_modified_diff(tmp_path: Path) -> None:
    target = tmp_path / "notes.txt"
    target.write_text("before\n", encoding="utf-8", newline="")
    snapshot_root = tmp_path / "snapshots"

    result = filesystem_module.write_file_tool(
        {
            "path": "notes.txt",
            "content": "after\n",
            "expected_read_snapshot": _full_read_snapshot(tmp_path, "notes.txt"),
        },
        _guard(tmp_path, snapshot_root),
    )

    assert result.success is True
    diff = result.metadata["diff"]
    assert diff["status"] == "modified"
    assert diff["additions"] == 1
    assert diff["deletions"] == 1
    assert diff["hunks"][0]["lines"] == ["-before", "+after"]
    snapshot_path = snapshot_root / f"{str(diff['before_hash']).removeprefix('sha256:')}.snap"
    assert snapshot_path.read_text(encoding="utf-8") == "before\n"


def test_write_file_succeeds_when_snapshot_capture_fails(tmp_path: Path) -> None:
    target = tmp_path / "notes.txt"
    target.write_text("before\n", encoding="utf-8", newline="")
    invalid_snapshot_root = tmp_path / "snapshot-root-file"
    invalid_snapshot_root.write_text("occupied", encoding="utf-8")

    result = filesystem_module.write_file_tool(
        {
            "path": "notes.txt",
            "content": "after\n",
            "expected_read_snapshot": _full_read_snapshot(tmp_path, "notes.txt"),
        },
        _guard(tmp_path, invalid_snapshot_root),
    )

    assert result.success is True
    assert result.metadata["diff"]["status"] == "modified"
    assert target.read_text(encoding="utf-8") == "after\n"


def test_write_file_empty_creation_has_created_summary_diff(tmp_path: Path) -> None:
    result = filesystem_module.write_file_tool(
        {"path": "empty.txt", "content": ""},
        _guard(tmp_path),
    )

    assert result.success is True
    assert result.metadata["changed"] is True
    diff = result.metadata["diff"]
    assert diff["status"] == "created"
    assert diff["review_state"] == "summary_only"
    assert diff["body_kind"] == "none"
    assert diff["additions"] == 0
    assert diff["deletions"] == 0
    assert diff["hunks"] == []


def test_write_file_no_op_does_not_attach_diff(tmp_path: Path) -> None:
    target = tmp_path / "same.txt"
    target.write_text("same\n", encoding="utf-8", newline="")

    result = filesystem_module.write_file_tool(
        {
            "path": "same.txt",
            "content": "same\n",
            "expected_read_snapshot": _full_read_snapshot(tmp_path, "same.txt"),
        },
        _guard(tmp_path),
    )

    assert result.success is True
    assert result.metadata["changed"] is False
    assert "diff" not in result.metadata


def test_edit_file_attaches_diff_from_locked_pre_mutation_text(tmp_path: Path) -> None:
    target = tmp_path / "notes.txt"
    target.write_bytes(b"hello world\r\n")

    result = edit_module.edit_file_tool(
        {
            "file_path": "notes.txt",
            "old_string": "world",
            "new_string": "earth",
            "expected_read_snapshot": _full_read_snapshot(tmp_path, "notes.txt"),
        },
        _guard(tmp_path),
    )

    assert result.success is True
    assert target.read_bytes() == b"hello earth\r\n"
    diff = result.metadata["diff"]
    assert diff["status"] == "modified"
    assert diff["additions"] == 1
    assert diff["deletions"] == 1
    assert diff["hunks"][0]["lines"] == ["-hello world", "+hello earth"]


def test_write_file_large_line_diff_is_summary_only(tmp_path: Path) -> None:
    target = tmp_path / "large.txt"
    target.write_text(f"{'a' * 2100}\n", encoding="utf-8", newline="")

    result = filesystem_module.write_file_tool(
        {
            "path": "large.txt",
            "content": f"{'b' * 2100}\n",
            "expected_read_snapshot": _full_read_snapshot(tmp_path, "large.txt"),
        },
        _guard(tmp_path),
    )

    assert result.success is True
    diff = result.metadata["diff"]
    assert diff["review_state"] == "summary_only"
    assert diff["body_kind"] == "summary_only"
    assert diff["truncated"] is True
    assert diff["truncation_reason"] == "line_limit"
    assert diff["additions"] == 1
    assert diff["deletions"] == 1
    assert diff["hunks"] == []


def test_write_file_succeeds_with_failed_diff_metadata_when_generation_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    def _boom(*_args, **_kwargs):
        raise RuntimeError("diff boom")

    monkeypatch.setattr(structured_diff_module, "compute_structured_diff", _boom)
    caplog.set_level(logging.WARNING)

    result = filesystem_module.write_file_tool(
        {"path": "notes.txt", "content": "hello\n"},
        _guard(tmp_path),
    )

    assert result.success is True
    assert (tmp_path / "notes.txt").read_text(encoding="utf-8") == "hello\n"
    diff = result.metadata["diff"]
    assert diff["status"] == "created"
    assert diff["review_state"] == "failed"
    assert diff["body_kind"] == "none"
    assert diff["truncated"] is True
    assert diff["truncation_reason"] == "diff_generation_failed"
    assert diff["hunks"] == []
    assert result.metadata["warnings"] == [
        {
            "code": "diff_generation_failed",
            "message": "Structured diff metadata could not be generated; file mutation succeeded.",
        }
    ]
    assert any(
        getattr(record, "event", "") == "tool.diff_generation_failed"
        for record in caplog.records
    )


def test_failed_diff_metadata_preserves_existing_warnings(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _return_no_diff(*_args, **_kwargs):
        return None

    monkeypatch.setattr(structured_diff_module, "compute_structured_diff", _return_no_diff)
    metadata: dict[str, object] = {
        "warnings": [
            {
                "code": "existing_warning",
                "message": "Existing warning remains visible.",
            }
        ]
    }

    file_state_module.attach_structured_diff_metadata(
        metadata,
        path="notes.txt",
        old_text="before\n",
        new_text="after\n",
        status="modified",
        logger=None,
    )

    assert metadata["warnings"] == [
        {
            "code": "existing_warning",
            "message": "Existing warning remains visible.",
        },
        {
            "code": "diff_generation_failed",
            "message": "Structured diff metadata could not be generated; file mutation succeeded.",
        },
    ]


# --- row 214 Q7: a write or edit of a credential file shows no file text -------------

_SECRET_FILE = "FIRST=1\nAPI_KEY=old-secret\nLAST=2\n"
_SECRET_LINES = ("FIRST=1", "API_KEY=old-secret", "LAST=2", "old-secret")
_SENSITIVE_PATHS = [
    ".env",
    "config/.ENV",
    "keys/id_rsa",
    ".aws/credentials",
    pytest.param("notes.txt", marks=requires_file_symlinks(), id="symlink-to-env"),
]


@pytest.fixture
def flags():  # type: ignore[no-untyped-def]
    saved = dict(tool_settings._FEATURE_FLAGS)

    def configure(**values: bool) -> None:
        tool_settings.configure_shell_security({**saved, **values})

    try:
        yield configure
    finally:
        tool_settings.configure_shell_security(saved)


def _make_secret_file(root: Path, name: str, content: str = _SECRET_FILE) -> str:
    """Create the file (or, for ``notes.txt``, a link to ``.env``); return the resolved path."""
    if name == "notes.txt":
        (root / ".env").write_text(content, encoding="utf-8", newline="")
        (root / name).symlink_to(root / ".env")
        return ".env"
    target = root / name
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8", newline="")
    return name


def _snapshot_for(root: Path, resolved_name: str) -> dict[str, object]:
    target = root / resolved_name
    return file_state_module.build_read_snapshot(
        relative_path=resolved_name,
        scope=file_state_module.READ_SNAPSHOT_SCOPE_FULL,
        stat_result=target.stat(),
        raw_bytes=target.read_bytes(),
    ).to_metadata()


def _assert_summary_only(diff: dict[str, object], *, additions: int, deletions: int) -> None:
    assert diff["review_state"] == "summary_only"
    assert diff["body_kind"] == "summary_only"
    assert diff["truncated"] is True
    assert diff["truncation_reason"] == "sensitive_path"
    assert diff["before_hash"] is None
    assert diff["after_hash"] is None
    assert diff["hash_kind"] == "diff_input_text"
    assert diff["hunks"] == []
    assert diff["diff_id"] == ""
    assert diff["operation_index"] == 0
    assert (diff["additions"], diff["deletions"]) == (additions, deletions)
    assert "old-secret" not in repr(diff)


@pytest.mark.parametrize("name", _SENSITIVE_PATHS)
def test_write_file_over_a_credential_file_returns_no_hunks_and_no_snapshot(
    tmp_path: Path, name: str
) -> None:
    resolved_name = _make_secret_file(tmp_path, name, "API_KEY=old-secret\n")
    snapshot_root = tmp_path / "snapshots"

    result = filesystem_module.write_file_tool(
        {
            "path": name,
            "content": "API_KEY=new-secret\n",
            "expected_read_snapshot": _snapshot_for(tmp_path, resolved_name),
        },
        _guard(tmp_path, snapshot_root),
    )

    assert result.success is True
    assert (tmp_path / resolved_name).read_text(encoding="utf-8") == "API_KEY=new-secret\n"
    assert result.output.startswith("Wrote ")
    diff = result.metadata["diff"]
    assert diff["status"] == "modified"
    _assert_summary_only(diff, additions=1, deletions=1)
    assert not snapshot_root.exists() or not any(snapshot_root.iterdir())
    assert "warnings" not in result.metadata


def test_write_file_creating_a_credential_file_returns_a_created_summary(tmp_path: Path) -> None:
    result = filesystem_module.write_file_tool(
        {"path": ".env", "content": "A=1\nB=2\n"}, _guard(tmp_path)
    )

    assert result.success is True
    diff = result.metadata["diff"]
    assert diff["status"] == "created"
    _assert_summary_only(diff, additions=2, deletions=0)


def test_artifact_store_write_of_a_credential_name_returns_no_hunks(tmp_path: Path) -> None:
    from sidecar.ai.tools.builtins import filesystem_write

    class _Store:
        def read(self, *_args: object, **_kwargs: object) -> None:
            return None

        def write_bytes_atomic(self, *_args: object, **_kwargs: object) -> None:
            return None

    result = filesystem_write._write_store_artifact_locked(
        store=_Store(),
        artifact_ref="ref",
        content="API_KEY=abc\n",
        encoded=b"API_KEY=abc\n",
        relative_path=".jenny/artifacts/.env",
        expected_read_snapshot=None,
        normalize_bom=False,
        pre_change_snapshot_root=None,
        is_object_pinned=lambda _key: False,
    )

    assert result.success is True
    _assert_summary_only(result.metadata["diff"], additions=1, deletions=0)


@pytest.mark.parametrize("name", _SENSITIVE_PATHS)
def test_edit_file_on_a_credential_file_returns_no_hunks_and_no_snapshot(
    tmp_path: Path, name: str
) -> None:
    resolved_name = _make_secret_file(tmp_path, name)
    snapshot_root = tmp_path / "snapshots"

    result = edit_module.edit_file_tool(
        {"file_path": name, "old_string": "FIRST=1", "new_string": "FIRST=9"},
        _guard(tmp_path, snapshot_root),
    )

    assert result.success is True
    assert result.output == f"The file {resolved_name} has been updated."
    assert (tmp_path / resolved_name).read_text(encoding="utf-8").startswith("FIRST=9\n")
    _assert_summary_only(result.metadata["diff"], additions=1, deletions=1)
    assert not snapshot_root.exists() or not any(snapshot_root.iterdir())


@pytest.mark.parametrize("name", _SENSITIVE_PATHS)
@pytest.mark.parametrize(
    "arguments",
    [
        {"old_string": "API_KEY=old-secrex", "new_string": "x"},
        {"edits": [{"old_string": "API_KEY=old-secrex", "new_string": "x"}]},
        {
            "edits": [
                {"old_string": "API_KEY=old-secrex", "new_string": "x"},
                {"old_string": "LAST=3", "new_string": "y"},
            ]
        },
    ],
    ids=["single", "batch-of-one", "batch-of-two"],
)
def test_edit_file_failure_on_a_credential_file_carries_no_file_text(
    tmp_path: Path, name: str, arguments: dict[str, object]
) -> None:
    _make_secret_file(tmp_path, name)

    result = edit_module.edit_file_tool({"file_path": name, **arguments}, _guard(tmp_path))

    assert result.success is False
    # Bug hunt JB-003: every failed edit of a credential file reads the same, with no reason.
    assert "the edit did not apply" in result.output and "sensitive_path" in result.output
    assert result.metadata == {"path": result.metadata["path"]}
    assert not any(line in result.output for line in _SECRET_LINES)
    assert "Closest matching region" not in result.output
    assert "Matched prefix" not in result.output


def test_edit_file_failure_on_an_ordinary_file_keeps_the_excerpt(tmp_path: Path) -> None:
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "secrets.py").write_text(_SECRET_FILE, encoding="utf-8", newline="")

    result = edit_module.edit_file_tool(
        {"file_path": "src/secrets.py", "old_string": "API_KEY=old-secrex", "new_string": "x"},
        _guard(tmp_path),
    )

    assert result.success is False
    assert "Closest matching region" in result.output
    assert "API_KEY=old-secret" in result.output


@pytest.mark.parametrize("name", ["src/secrets.py", ".env/lib/site.py"])
def test_a_secrets_named_source_file_and_a_dotenv_virtualenv_stay_visible(
    tmp_path: Path, name: str
) -> None:
    target = tmp_path / name
    target.parent.mkdir(parents=True)
    target.write_text("before\n", encoding="utf-8", newline="")

    result = edit_module.edit_file_tool(
        {"file_path": name, "old_string": "before", "new_string": "after"}, _guard(tmp_path)
    )

    assert result.success is True
    diff = result.metadata["diff"]
    assert diff["review_state"] == "full"
    assert diff["hunks"][0]["lines"] == ["-before", "+after"]


def test_sensitive_path_guard_off_restores_hunks_hashes_and_excerpt(
    tmp_path: Path, flags
) -> None:  # type: ignore[no-untyped-def]
    flags(sensitive_path_guard=False)
    _make_secret_file(tmp_path, ".env")
    snapshot_root = tmp_path / "snapshots"

    edited = edit_module.edit_file_tool(
        {"file_path": ".env", "old_string": "FIRST=1", "new_string": "FIRST=9"},
        _guard(tmp_path, snapshot_root),
    )
    missed = edit_module.edit_file_tool(
        {"file_path": ".env", "old_string": "API_KEY=old-secrex", "new_string": "x"},
        _guard(tmp_path),
    )

    diff = edited.metadata["diff"]
    assert diff["review_state"] == "full"
    assert "API_KEY=old-secret" in "\n".join(diff["hunks"][0]["lines"])
    assert str(diff["before_hash"]).startswith("sha256:")
    assert any(snapshot_root.iterdir())
    assert "API_KEY=old-secret" in missed.output


def test_summary_only_counts_survive_a_failed_diff_computation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def _boom(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("diff exploded")

    monkeypatch.setattr(structured_diff_module, "compute_structured_diff", _boom)
    metadata: dict[str, object] = {}

    file_state_module.attach_structured_diff_metadata(
        metadata,
        path=".env",
        old_text="A=1\n",
        new_text="A=2\n",
        status="modified",
        logger=None,
    )

    diff = metadata["diff"]
    assert diff["status"] == "modified"
    _assert_summary_only(diff, additions=0, deletions=0)
    assert "warnings" not in metadata


def test_a_junction_into_a_credential_folder_is_still_hidden(tmp_path: Path) -> None:
    _make_secret_file(tmp_path, ".aws/credentials")
    make_dir_link(tmp_path / "notes", tmp_path / ".aws")

    edited = edit_module.edit_file_tool(
        {"file_path": "notes/credentials", "old_string": "FIRST=1", "new_string": "FIRST=9"},
        _guard(tmp_path),
    )
    missed = edit_module.edit_file_tool(
        {"file_path": "notes/credentials", "old_string": "API_KEY=old-secrex", "new_string": "x"},
        _guard(tmp_path),
    )

    assert edited.success is True
    _assert_summary_only(edited.metadata["diff"], additions=1, deletions=1)
    assert missed.success is False
    assert not any(line in missed.output for line in _SECRET_LINES)
