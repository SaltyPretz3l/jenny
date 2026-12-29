from __future__ import annotations

from types import SimpleNamespace

import pytest

from sidecar.ai.config import parse_runtime_config
from sidecar.ai.context.builder import ContextBuilder, SkillScope
from sidecar.ai.context.runtime_overlays import build_dynamic_system_messages


def _builder_with_skills(tmp_path, *, disabled_skill_ids: tuple[str, ...] = ()) -> ContextBuilder:
    bundled_root = tmp_path / "bundled"
    for slug, always in (("hidden-index", False), ("hidden-inline", True), ("visible", False)):
        skill_dir = bundled_root / slug
        skill_dir.mkdir(parents=True)
        (skill_dir / "SKILL.md").write_text(
            f"---\nname: {slug}\nmetadata:\n  jenny:\n    always: {str(always).lower()}\n---\n{slug} body\n",
            encoding="utf-8",
        )
    return ContextBuilder(
        tmp_path / "workspace",
        skill_scopes=(SkillScope(scope="bundled", root=bundled_root, enabled=True),),
        disabled_skill_ids=disabled_skill_ids,
        skills_system_enabled=True,
    )


def _skills_messages(builder: ContextBuilder, *, engine_type: str, policy: str) -> list[str]:
    messages = build_dynamic_system_messages(
        context_builder=builder,
        config=SimpleNamespace(
            engine_type=engine_type,
            skills_auto_index=policy,
            assistant_name="Jenny",
        ),
    )
    return [
        str(message["content"])
        for message in messages
        if "Runtime Skills Overlay" in str(message["content"])
    ]


def test_disabled_skill_ids_are_excluded_from_inline_and_index(tmp_path) -> None:
    builder = _builder_with_skills(
        tmp_path,
        disabled_skill_ids=("bundled/hidden-index", "bundled/hidden-inline"),
    )

    message = builder.build_skills_system_message()

    assert "visible" in message
    assert "hidden-index" not in message
    assert "hidden-inline" not in message


@pytest.mark.parametrize("engine_type", ["ollama", "vllm", "openai-compatible"])
def test_auto_index_is_suppressed_for_local_engines(tmp_path, engine_type: str) -> None:
    assert _skills_messages(
        _builder_with_skills(tmp_path), engine_type=engine_type, policy="auto"
    ) == []


def test_auto_index_renders_for_remote_engine(tmp_path) -> None:
    assert _skills_messages(
        _builder_with_skills(tmp_path), engine_type="codex-cli", policy="auto"
    )


def test_explicit_on_renders_for_ollama(tmp_path) -> None:
    assert _skills_messages(
        _builder_with_skills(tmp_path), engine_type="ollama", policy="on"
    )


def test_explicit_off_suppresses_codex_cli(tmp_path) -> None:
    assert _skills_messages(
        _builder_with_skills(tmp_path), engine_type="codex-cli", policy="off"
    ) == []


def test_runtime_config_parses_skill_policy_defaults_and_values() -> None:
    assert parse_runtime_config({}).skills_disabled_ids == ()
    assert parse_runtime_config({}).skills_auto_index == "auto"
    config = parse_runtime_config(
        {
            "skills_disabled_ids": ["bundled/one", "bundled/one", "project/team/two"],
            "skills_auto_index": "off",
        }
    )
    assert config.skills_disabled_ids == ("bundled/one", "project/team/two")
    assert config.skills_auto_index == "off"


def test_auto_index_false_omits_skill_from_overlay_but_keeps_explicit_invocation(
    tmp_path,
) -> None:
    user_root = tmp_path / "user"
    explicit_dir = user_root / "deploy-check"
    explicit_dir.mkdir(parents=True)
    (explicit_dir / "SKILL.md").write_text(
        (
            "---\n"
            "name: Deploy Check\n"
            "description: Verify release artifacts before tagging.\n"
            "command: deploy-check\n"
            "autoIndex: false\n"
            "---\n"
            "1. Run the test suite.\n"
            "2. Confirm clean git status.\n"
        ),
        encoding="utf-8",
    )
    indexed_dir = user_root / "always-visible"
    indexed_dir.mkdir(parents=True)
    (indexed_dir / "SKILL.md").write_text(
        "---\nname: Always Visible\ndescription: General helper.\n---\nHelper body.\n",
        encoding="utf-8",
    )

    builder = ContextBuilder(
        tmp_path / "workspace",
        skill_scopes=(SkillScope(scope="user", root=user_root, enabled=True),),
        skills_system_enabled=True,
    )

    overlay_messages = _skills_messages(builder, engine_type="ollama", policy="on")
    assert len(overlay_messages) == 1
    assert "Always Visible" in overlay_messages[0]
    assert "Deploy Check" not in overlay_messages[0]
    assert "deploy-check" not in overlay_messages[0]

    remote_overlay = _skills_messages(builder, engine_type="codex-cli", policy="auto")
    assert len(remote_overlay) == 1
    assert "Deploy Check" not in remote_overlay[0]

    invoked = builder.build_invoked_skill_system_message({"id": "user/deploy-check"})
    assert "## Invoked Skill: Deploy Check" in invoked
    assert "Run the test suite." in invoked

    mentioned = builder.build_mentioned_skill_system_message("Please run /deploy-check on this")
    assert "## Invoked Skill: Deploy Check" in mentioned
    assert "Confirm clean git status." in mentioned


def test_auto_index_false_only_catalog_produces_empty_overlay(tmp_path) -> None:
    user_root = tmp_path / "user"
    for slug, key in (("snake-optout", "auto_index"), ("kebab-optout", "auto-index")):
        skill_dir = user_root / slug
        skill_dir.mkdir(parents=True)
        (skill_dir / "SKILL.md").write_text(
            f"---\nname: {slug}\n{key}: false\n---\nSteps for {slug}.\n",
            encoding="utf-8",
        )

    builder = ContextBuilder(
        tmp_path / "workspace",
        skill_scopes=(SkillScope(scope="user", root=user_root, enabled=True),),
        skills_system_enabled=True,
    )

    assert builder.build_skills_system_message() == ""
    assert _skills_messages(builder, engine_type="ollama", policy="on") == []
    assert "Steps for snake-optout." in builder.build_invoked_skill_system_message(
        {"id": "user/snake-optout"}
    )
    assert "Steps for kebab-optout." in builder.build_mentioned_skill_system_message(
        "Use /kebab-optout now"
    )


def test_quoted_yaml_frontmatter_round_trip_with_special_chars(tmp_path) -> None:
    from sidecar.ai.context.builder_shared import _extract_frontmatter, _split_frontmatter

    content = (
        "---\n"
        'name: "Check layout: #1 \\"strict\\" guide"\n'
        'description: "Verify #header: alignment & \\"quotes\\""\n'
        "command: check-layout\n"
        "autoIndex: false\n"
        "allowedTools:\n"
        "  - read_file\n"
        "  - grep_search\n"
        "---\n\n"
        "1. Inspect the layout.\n"
    )
    frontmatter, body = _split_frontmatter(content)
    name, description, command, when_to_use, allowed_tools, always, auto_index = (
        _extract_frontmatter(frontmatter, skill_path=tmp_path / "check-layout" / "SKILL.md")
    )

    assert name == 'Check layout: #1 "strict" guide'
    assert description == 'Verify #header: alignment & "quotes"'
    assert command == "check-layout"
    assert when_to_use == ""
    assert allowed_tools == ("read_file", "grep_search")
    assert always is False
    assert auto_index is False
    assert body.strip() == "1. Inspect the layout."
