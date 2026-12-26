"""Bounded context reads: a non-regular workspace entry is rejected before any open."""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from sidecar.ai.context.context_io import discover_skill_files, read_bounded_context_text
from tests.sidecar._platform_skips import make_dir_link


def test_non_regular_entry_is_rejected_before_open(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A directory stands in for a FIFO (which would block the open on POSIX):
    # the stat already says "not a regular file", so no open may happen.
    target = tmp_path / "agentj.md"
    target.mkdir()
    opened: list[str] = []
    real_open = os.open

    def spy(path: object, *args: object, **kwargs: object) -> int:
        opened.append(str(path))
        return real_open(path, *args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(os, "open", spy)

    result = read_bounded_context_text(
        target, authorized_root=tmp_path, max_bytes=1024, truncate=True
    )

    assert result.text is None
    assert result.reason == "not_regular_file"
    assert opened == []


@pytest.mark.parametrize("linked", [".jenny", ".jenny/skills"])
def test_discovery_skips_a_project_skills_folder_reached_through_a_link(
    tmp_path: Path, linked: str
) -> None:
    project = tmp_path / "project"
    outside = tmp_path / "outside"
    planted = (outside / "skills" if linked == ".jenny" else outside) / "planted"
    planted.mkdir(parents=True)
    (planted / "SKILL.md").write_text("outside", encoding="utf-8")
    project.mkdir()
    if linked == ".jenny/skills":
        (project / ".jenny").mkdir()
    make_dir_link(project / linked, outside)

    found = discover_skill_files(
        project / ".jenny" / "skills",
        max_depth=8, max_entries=64, max_files=8, max_seconds=5.0,
    )

    assert found.files == ()
    assert found.truncation_reasons == ("unsafe_scope_root",)
