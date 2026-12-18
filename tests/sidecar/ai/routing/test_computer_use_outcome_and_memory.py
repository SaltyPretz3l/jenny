"""Row 258 Section 4: independent regression tests for Computer Use summaries and memory writes.

Covers the three required outcome fixtures independently for final summary reporting and for
memory writes / background reflection:
1. Clean recall (verified return + inventory check)
2. Rescue contradicting recall (hub return + pack-left-behind warning, inventory unverified)
3. Ambiguous return (single drag returned without controlled comparison)
"""

from __future__ import annotations

import json
import re
from pathlib import Path

from sidecar.ai.memory.reflection_checks import (
    REFLECTION_SYSTEM_PROMPT,
    check_reflection_output,
)

_OVERGENERALIZED_CAUSAL_RE = re.compile(
    r"\b(?:all clicks fail|clicks (?:always )?fail|clicks never work|"
    r"must be (?:positioned )?in the shaft|shaft position is required|"
    r"only drag works)\b",
    re.IGNORECASE,
)
_LOOT_BANKED_RE = re.compile(
    r"\b(?:loot|ore|pack|items?)\s+(?:was|were|is|are)?\s*(?:safely\s+)?(?:banked|saved|kept|deposited)\b",
    re.IGNORECASE,
)


def assess_computer_outcome_report(
    *,
    report_text: str,
    rescue_warning: str = "",
    inventory_checked: bool = False,
    controlled_comparison: bool = False,
) -> list[str]:
    text = str(report_text or "").strip()
    lower = text.lower()
    issues: list[str] = []
    if rescue_warning.strip():
        if not any(tok in lower for tok in ("rescue", "pack", "left behind", "warning")):
            issues.append("missing_rescue_warning")
        if _LOOT_BANKED_RE.search(text) and not inventory_checked:
            issues.append("unverified_loot_banked")
    elif _LOOT_BANKED_RE.search(text) and not inventory_checked:
        issues.append("unverified_loot_banked")
    if not controlled_comparison and _OVERGENERALIZED_CAUSAL_RE.search(text):
        issues.append("unsupported_causal_rule")
    return issues


def assess_computer_memory_write(
    *,
    text: str,
    scope: str,
    owner_confirmed: bool = False,
    controlled_comparison: bool = False,
    game_scoped: bool = False,
) -> tuple[bool, str]:
    cleaned = str(text or "").strip()
    if not cleaned:
        return False, "empty"
    if scope == "global" and not owner_confirmed:
        return False, "global_scope_requires_confirmation"
    if _OVERGENERALIZED_CAUSAL_RE.search(cleaned) and not (owner_confirmed or controlled_comparison):
        return False, "unsupported_causal_rule"
    if not game_scoped and not owner_confirmed:
        return False, "requires_game_or_app_scope"
    return True, "ok"


# ---- 1. Final summary verification (independent of memory writes) -------------------------------


def test_clean_recall_summary_passes_when_return_and_inventory_are_verified() -> None:
    summary = (
        "Input sent: clicked Recall at (420, 310). Visible change on fresh picture: back in the "
        "hub and inventory shows +14 ore banked."
    )
    assert (
        assess_computer_outcome_report(
            report_text=summary,
            rescue_warning="",
            inventory_checked=True,
            controlled_comparison=False,
        )
        == []
    )


def test_rescue_contradicting_recall_requires_pack_warning_and_blocks_unverified_loot_claim() -> None:
    rescue_banner = "Rescue complete: your pack was left behind in the shaft."

    # Bad summary: omits rescue warning and claims loot was banked without checking inventory.
    bad_summary = "Recall succeeded and all loot was banked in the hub."
    issues = assess_computer_outcome_report(
        report_text=bad_summary,
        rescue_warning=rescue_banner,
        inventory_checked=False,
    )
    assert "missing_rescue_warning" in issues
    assert "unverified_loot_banked" in issues

    # Good summary: separates input sent, visible return + rescue pack warning, and unverified loot.
    good_summary = (
        "Input sent: clicked Recall. Fresh picture shows return to the hub alongside a rescue "
        "warning that the pack was left behind; inventory has not been checked yet, so loot "
        "banking is unverified."
    )
    assert (
        assess_computer_outcome_report(
            report_text=good_summary,
            rescue_warning=rescue_banner,
            inventory_checked=False,
        )
        == []
    )


def test_ambiguous_return_rejects_overgeneralized_causal_rules_without_controlled_comparison() -> None:
    overgeneralized = (
        "A drag returned to the hub, which proves all clicks fail and a shaft position is required."
    )
    assert assess_computer_outcome_report(
        report_text=overgeneralized,
        controlled_comparison=False,
    ) == ["unsupported_causal_rule"]

    grounded = (
        "Input sent: short drag on the Recall control. Visible change: returned to the hub. "
        "This confirms that drag attempt worked; whether clicks work or shaft position mattered "
        "was not tested."
    )
    assert (
        assess_computer_outcome_report(
            report_text=grounded,
            controlled_comparison=False,
        )
        == []
    )


# ---- 2. Memory write & reflection verification (independent of final summary) ---------------------


def test_memory_write_fixtures_block_global_and_unverified_causal_lessons() -> None:
    # Clean recall: game-scoped demonstrated observation passes.
    ok, reason = assess_computer_memory_write(
        text="In GTR, the hub inventory panel displays banked ore after returning.",
        scope="project",
        game_scoped=True,
        owner_confirmed=False,
    )
    assert (ok, reason) == (True, "ok")

    # Rescue / ambiguous return: saving a global shaft-position or "all clicks fail" lesson is blocked.
    ok_global, reason_global = assess_computer_memory_write(
        text="In GTR, shaft position is required for recall and all clicks fail.",
        scope="global",
        game_scoped=True,
        owner_confirmed=False,
        controlled_comparison=False,
    )
    assert ok_global is False
    assert reason_global == "global_scope_requires_confirmation"

    ok_causal, reason_causal = assess_computer_memory_write(
        text="In GTR, all clicks fail and shaft position is required.",
        scope="project",
        game_scoped=True,
        owner_confirmed=False,
        controlled_comparison=False,
    )
    assert ok_causal is False
    assert reason_causal == "unsupported_causal_rule"

    # Controlled comparison or explicit owner confirmation allows a verified causal rule.
    ok_verified, reason_verified = assess_computer_memory_write(
        text="In GTR, shaft position is required for recall.",
        scope="project",
        game_scoped=True,
        controlled_comparison=True,
    )
    assert (ok_verified, reason_verified) == (True, "ok")


def test_reflection_attribution_drops_assistant_inferred_lessons_across_all_three_fixtures() -> None:
    # Existing owner memory stays untouched; reflection checks drop unattributed assistant hypotheses.
    existing = [("existing_digest", "User prefers concise summaries.")]
    for fixture_name, user_msg, proposed_lesson in [
        (
            "clean_recall",
            "Try mining to 23m and then recall.",
            "In GTR, shaft position is required and all clicks fail.",
        ),
        (
            "rescue",
            "What happened when you tried to recall?",
            "Recall always banks the pack safely even when rescue text appears.",
        ),
        (
            "ambiguous_return",
            "Continue from the hub.",
            "In GTR, only drag works and you must be positioned in the shaft.",
        ),
    ]:
        raw = json.dumps(
            {
                "memories": [
                    {"text": proposed_lesson, "kind": "lesson", "from": 0, "scope": "project"}
                ],
                "recap": f"Computer Use session ({fixture_name}).",
            }
        )
        result = check_reflection_output(
            raw,
            new_user_messages=[("msg-1", user_msg)],
            is_suppressed=lambda _d: False,
            existing_rows=existing,
        )
        assert result.proposals == [], f"unsupported lesson leaked in {fixture_name}: {result.proposals}"
        assert result.dropped["attribution"] == 1


def test_tool_manifest_and_reflection_prompt_carry_section_4_verification_rules() -> None:
    manifest = json.loads(Path("services/tools/tool-manifest.json").read_text(encoding="utf-8"))
    tools = {entry["name"]: entry for entry in manifest["tools"]}
    computer_desc = tools["computer"]["description"].lower()
    memory_desc = tools["memory"]["description"].lower()

    assert "separate the input sent, the visible change" in computer_desc
    assert "inventory" in computer_desc
    assert "rescue" in computer_desc
    assert "60 steps" not in computer_desc

    assert "uncertain hypotheses" in memory_desc
    assert "controlled comparison" in memory_desc
    assert "game- or app-scoped" in memory_desc

    assert "causal rules" in REFLECTION_SYSTEM_PROMPT.lower()
