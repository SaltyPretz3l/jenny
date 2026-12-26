"""Tool-policy snapshot dataclasses, split from ``config_models`` to keep it under the size cap."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class ToolPolicyRuleMatch:
    """Match conditions for a tool-policy rule.

    Mirrors the Electron-side ``services/tools/tool-policy-evaluator.js``
    rule shape. Fields are ``None`` when the matcher is not constrained on
    that dimension.
    """

    tool_id: str | None = None
    action: str | None = None
    tool_family: str | None = None
    source_kind: str | None = None
    mode: tuple[str, ...] = ()
    path_prefix: str | None = None
    mcp_server: str | None = None
    # Row 103: a run_command rule for one program + subcommand (any arguments)
    # or one exact command; see sidecar/ai/tools/command_prefix.py.
    command_prefix: str | None = None
    command_exact: str | None = None
    # Row 252, rules made in Settings: one command and anything typed after it (deny and ask only;
    # sidecar/ai/tools/command_start.py), and the one folder a command_exact rule applies in.
    command_start: str | None = None
    command_cwd: str | None = None


@dataclass(frozen=True)
class ToolPolicyRule:
    """One ordered entry in the policy rule list."""

    id: str
    decision: str  # 'auto' | 'ask' | 'deny'
    reason: str
    match: ToolPolicyRuleMatch
    # An ask that outranks every allow and that only a person's answer to the call settles.
    fresh_approval: bool = False


@dataclass(frozen=True)
class ToolPolicySnapshot:
    """Immutable per-run snapshot of the Electron-owned tool policy.

    Threaded through ``buildManagedSidecarConfig`` on init/refresh so retries,
    subagents, and automations all see the same policy that was in force when
    the parent ``chat.send`` started. The Electron-side
    ``ToolPermissionStore.getSnapshot()`` produces the JSON payload that
    ``RuntimeConfig.tool_policy_snapshot`` is built from.
    """

    version: int = 1
    legacy_policies: tuple[tuple[str, str], ...] = ()
    rules: tuple[ToolPolicyRule, ...] = ()

    @classmethod
    def empty(cls) -> "ToolPolicySnapshot":
        return cls()

    def legacy_decision_for(self, tool_name: str) -> str | None:
        for name, decision in self.legacy_policies:
            if name == tool_name:
                return decision
        return None
