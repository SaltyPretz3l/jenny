"""The real sidecar under a non-ASCII profile, home and workspace path.

new-test-file: a new surface (Windows user folders with non-ASCII names, a bug
class two other local-AI apps fixed in 2026-11/12); the headless permission file
is about approvals and stays focused on them.

The environment matches what Electron gives the sidecar: no PYTHONIOENCODING
and no PYTHONUTF8, so Python's ANSI code page is in force for text streams.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
FOLDER = "Jöhn Ünïcødé 用户 Пользователь"


def test_replay_turn_reads_writes_and_lists_under_a_non_ascii_profile(tmp_path: Path) -> None:
    base = tmp_path / FOLDER
    home = base / "home"
    workspace = base / "workspace 工作"
    for folder in (home, workspace):
        folder.mkdir(parents=True)
    (workspace / "notes ü.txt").write_text("read-sentinel-violet ✓", encoding="utf-8")
    script = base / "replay.json"
    calls = [
        {"tool_calls": [{"tool_id": "read_file", "arguments": {"path": "notes ü.txt"}}]},
        {"tool_calls": [{"tool_id": "write_file", "arguments": {"path": "out 出力.txt", "content": "written ✓"}}]},
        {"tool_calls": [{"tool_id": "list_dir", "arguments": {"path": "."}}]},
        {"text": "probe complete"},
    ]
    script.write_text(json.dumps({"version": 1, "calls": calls}), encoding="utf-8")
    config = base / "config.json"
    config.write_text(json.dumps({
        "engine_type": "replay", "model": "replay-default", "mode": "assist",
        "replay_script_path": str(script), "replay_delay_ms": 0,
        "memory_db_path": str(base / "memory.db"),
        "tools_workspace_root": str(workspace), "tools_web_enabled": False,
        "tools_confirm_side_effects": True,
    }), encoding="utf-8")
    env = {
        key: value for key, value in os.environ.items()
        if key.upper() not in {"PYTHONIOENCODING", "PYTHONUTF8"} and not key.upper().startswith("JENNY_")
    }
    env.update({"HOME": str(home), "USERPROFILE": str(home), "PYTHONPATH": str(ROOT), "PYTHONUNBUFFERED": "1"})

    result = subprocess.run(
        [sys.executable, "-m", "sidecar", "--prompt", "Exercise the scripted tools.",
         "--config", str(config), "--auto-approve-tools", "^(read_file|write_file|list_dir)$",
         "--output-format", "json"],
        input=b"", capture_output=True, cwd=workspace, env=env, timeout=90, check=False,
    )

    assert result.returncode == 0, result.stderr.decode("utf-8", "replace")
    document = json.loads(result.stdout.decode("utf-8"))
    tool_results = [
        str((item.get("params") or {}).get("output") or "")
        for item in document["notifications"]
        if item.get("method") == "tool.result"
    ]
    assert len(tool_results) == 3, tool_results
    assert "read-sentinel-violet ✓" in tool_results[0]
    assert "out 出力.txt" in tool_results[1]
    assert "notes ü.txt" in tool_results[2] and "out 出力.txt" in tool_results[2]
    assert (workspace / "out 出力.txt").read_text(encoding="utf-8") == "written ✓"
    assert document["response_text"] == "probe complete"
