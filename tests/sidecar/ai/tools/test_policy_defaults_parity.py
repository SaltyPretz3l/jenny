"""The built-in tool policy defaults are derived from one manifest in two languages.

Both ``services/tools/tool-policy-evaluator.js`` (Electron-owned tools) and
``sidecar/ai/tools/policy_rules.py`` (sidecar tools) derive their built-in
defaults from ``services/tools/tool-manifest.json`` (``policy_default``).
This test verifies that both live runtime tables agree with each other and with
the manifest.
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

from sidecar.ai.tools import policy

_REPO_ROOT = Path(__file__).resolve().parents[4]
_EVALUATOR = _REPO_ROOT / "services" / "tools" / "tool-policy-evaluator.js"
_MANIFEST = _REPO_ROOT / "services" / "tools" / "tool-manifest.json"


def _javascript_defaults() -> dict[str, str]:
    script = (
        f"const {{ DEFAULT_TOOL_DEFAULTS }} = require({json.dumps(str(_EVALUATOR))});"
        "process.stdout.write(JSON.stringify(DEFAULT_TOOL_DEFAULTS));"
    )
    completed = subprocess.run(
        ["node", "-e", script],
        capture_output=True,
        text=True,
        check=True,
    )
    table = json.loads(completed.stdout)
    assert isinstance(table, dict) and table, "JS evaluator returned empty DEFAULT_TOOL_DEFAULTS"
    return {str(key): str(value) for key, value in table.items()}


def _manifest_defaults() -> dict[str, str]:
    payload = json.loads(_MANIFEST.read_text(encoding="utf-8"))
    return {
        str(entry["name"]): str(entry["policy_default"])
        for entry in payload["tools"]
        if isinstance(entry.get("policy_default"), str)
    }


def test_javascript_and_python_default_tables_agree() -> None:
    expected = _manifest_defaults()
    assert expected
    assert dict(policy._DEFAULT_TOOL_DEFAULTS) == expected
    assert _javascript_defaults() == expected
