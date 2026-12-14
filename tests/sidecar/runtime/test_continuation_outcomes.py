from __future__ import annotations

import hashlib
import json

import pytest

from sidecar.runtime.chat_continuation_resume import HydratedBeforeToolDispatchResume
from sidecar.runtime.continuation_codec import encode_continuation_checkpoint
from tests.sidecar.runtime.test_chat_continuation_resume import _canonical
from tests.sidecar.runtime.test_dependency_continuation_resume import dependency_artifacts


def artifacts(*, mixed=False, mutate=None):
    source = dependency_artifacts()
    checkpoint = json.loads(source["checkpoint_body"])
    receipt = {"root_run_id": "root_1", "child_work_id": "child_1",
               "session_id": "child_session", "turn_id": "child_turn"}
    # Raw provider bytes deliberately differ from normalized child-receipt bytes.
    output = json.dumps(receipt, indent=2)
    checkpoint["completed_spawn_refs"][0]["result_sha256"] = hashlib.sha256(
        _canonical(receipt)).hexdigest()
    event = {"event_id": "stream_a:canonical:3", "turn_id": checkpoint["identity"]["turn_id"],
             "kind": "tool_result", "tool_call_id": "spawn_1", "payload": {
                 "tool_name": "session_spawn", "success": True, "tool_output_summary": output,
                 "tool_input": {"task": "Read"}, "metadata": {"effects": "unknown"}}}
    events = [event]
    if mixed:
        checkpoint.update(base_schema_version=5, completed_wait_refs=[], prior_checkpoint_ref=None,
                          prior_effect_count=0, completed_effect_refs=[{
                              "call_id": "spawn_1", "tool_id": "session_spawn", "success": True,
                              "result_sha256": hashlib.sha256(output.encode()).hexdigest()}])
    if mutate:
        mutate(checkpoint, events)
    body = _canonical(events)
    checkpoint["canonical_refs"]["turn_ref"]["sha256"] = hashlib.sha256(body).hexdigest()
    encoded = encode_continuation_checkpoint(checkpoint)
    source.update(checkpoint_body=encoded.body, checkpoint_sha256=encoded.sha256,
                  canonical_events_bytes=body, allow_dependency=True)
    source["checkpoint_ref"].update(sha256=encoded.sha256, bytes=len(encoded.body))
    return source


@pytest.mark.parametrize("mixed", [False, True])
def test_dependency_hydrates_exact_outputs_separately_from_child_receipt_hash(mixed):
    source = artifacts(mixed=mixed)
    hydrated = HydratedBeforeToolDispatchResume.from_artifacts(**source)
    outcome, = hydrated.completed_outcomes()
    assert outcome.output == json.loads(source["canonical_events_bytes"])[0]["payload"]["tool_output_summary"]
    assert outcome.metadata == {"effects": "unknown"}
    assert outcome.call_id == "spawn_1"


def test_mixed_dependency_requires_canonical_outcome_carrier():
    source = artifacts(mixed=True)
    del source["canonical_events_bytes"]
    with pytest.raises(ValueError, match="decision_canonical_events_missing"):
        HydratedBeforeToolDispatchResume.from_artifacts(**source)


@pytest.mark.parametrize("mixed", [False, True])
@pytest.mark.parametrize("change", ["result", "missing", "duplicate", "mutation", "attachment"])
def test_dependency_refuses_inconsistent_or_unsupported_outcome_evidence(mixed, change):
    def mutate(_checkpoint, events):
        payload = events[0]["payload"]
        if change == "result":
            payload["tool_output_summary"] = '{}'
        elif change == "missing":
            events.clear()
        elif change == "duplicate":
            events.append(events[0])
        elif change == "mutation":
            payload["metadata"]["workspace_change_set"] = {}
        else:
            payload["trusted_attachment_refs"] = [{"id": "unrestored"}]
    with pytest.raises(ValueError):
        HydratedBeforeToolDispatchResume.from_artifacts(**artifacts(mixed=mixed, mutate=mutate))


def _bounded_body(events):
    body = json.dumps(events, separators=(",", ":")).encode()
    return body, {"canonical_refs": {"turn_ref": {"sha256": hashlib.sha256(body).hexdigest()}}}


def test_outcome_carrier_bounds_match_the_saved_turn_ceiling():
    from sidecar.runtime import continuation_outcomes as outcomes

    # Lockstep with MAX_CONTINUATION_TURN_EVENTS / MAX_CONTINUATION_EVENTS_BYTES in
    # services/session-runtime/continuation-events.js.
    assert outcomes._MAX_EVENTS == 16_384
    assert outcomes.MAX_CANONICAL_EVENTS_BYTES == 4 * 1024 * 1024
    body, checkpoint = _bounded_body([{"kind": "reasoning_phase"}] * (outcomes._MAX_EVENTS + 1))
    with pytest.raises(ValueError, match="decision_canonical_events_invalid"):
        outcomes.decode_continuation_outcomes(body, checkpoint)
    big = [{"kind": "reasoning_phase", "text": "x" * (outcomes.MAX_CANONICAL_EVENTS_BYTES // 2)}] * 2
    body, checkpoint = _bounded_body(big)
    assert len(body) > outcomes.MAX_CANONICAL_EVENTS_BYTES
    with pytest.raises(ValueError, match="decision_canonical_events_invalid"):
        outcomes.decode_continuation_outcomes(body, checkpoint)


def test_resume_carrier_admits_a_saved_turn_events_body_above_one_mebibyte():
    import base64

    from sidecar.runtime.chat_continuation_input import _bytes
    from sidecar.runtime.continuation_codec_fields import (
        MAX_CANONICAL_EVENTS_BYTES,
        MAX_CONTINUATION_BODY_BYTES,
    )

    body = b"[" + b" " * (2 * 1024 * 1024) + b"]"
    encoded = base64.b64encode(body).decode("ascii")
    assert _bytes(encoded, "canonical_events_bytes", MAX_CANONICAL_EVENTS_BYTES) == body
    with pytest.raises(ValueError, match="bounded canonical base64"):
        _bytes(encoded, "checkpoint_body")  # the other artifacts keep the 1 MiB bound
    assert len(body) > MAX_CONTINUATION_BODY_BYTES


def test_resume_events_cap_is_the_same_real_value_in_javascript_and_python():
    import shutil
    import subprocess
    from pathlib import Path

    from sidecar.runtime.continuation_codec_fields import MAX_CANONICAL_EVENTS_BYTES

    node = shutil.which("node")
    if node is None:
        pytest.skip("node is not on PATH")
    script = (
        "const e = require('./services/session-runtime/continuation-events');"
        "process.stdout.write(JSON.stringify([e.MAX_CONTINUATION_EVENTS_BYTES,"
        " e.MAX_CONTINUATION_PARK_EVENTS_BYTES]));"
    )
    result = subprocess.run([node, "-e", script], cwd=Path(__file__).resolve().parents[3],
                            capture_output=True, text=True, timeout=60, check=False)
    assert result.returncode == 0, result.stderr
    resume_cap, park_cap = json.loads(result.stdout)
    assert resume_cap == MAX_CANONICAL_EVENTS_BYTES
    # A plain park keeps a larger cap: its resume rebuilds history, not this carrier field.
    assert park_cap > resume_cap


def _base64_length(raw: int) -> int:
    return 4 * -(-raw // 3)


def test_resume_frame_budget_typical_fits_and_worst_case_needs_the_pre_send_check():
    # Every field the resume carrier accepts, with its bound. The worst case does not fit
    # the 10 MiB frame; Electron's pre-send frame check refuses it before sending (pinned
    # in tests/session-runtime/managed-checkpoint-send.test.js). A typical resume at the
    # events cap fits.
    from sidecar.runtime import approval_input_bundle, chat_continuation_input
    from sidecar.runtime.chat_continuation_input import _bytes
    from sidecar.runtime.continuation_codec_fields import (
        MAX_CANONICAL_EVENTS_BYTES,
        MAX_CONTINUATION_BODY_BYTES,
    )
    from sidecar.server import MAX_CONTENT_LENGTH_BYTES

    base64_caps = {
        "checkpoint_body": MAX_CONTINUATION_BODY_BYTES,
        "tool_batch_bytes": MAX_CONTINUATION_BODY_BYTES,
        "frozen_input_bytes": MAX_CONTINUATION_BODY_BYTES,
        # Exclusive with approved_call, one call of the (already counted) tool batch.
        "approval_inputs_bytes": approval_input_bundle._MAX_BYTES,
        "canonical_events_bytes": MAX_CANONICAL_EVENTS_BYTES,
    }
    small = {"checkpoint_sha256", "checkpoint_ref", "resolved_source_attempt",
             "tool_batch_sha256", "frozen_input_sha256", "approved_call"}
    accepted = set(chat_continuation_input._KEYS) | {
        "canonical_events_bytes", "approval_inputs_bytes", "approved_call"}
    assert set(base64_caps) | small == accepted
    for name, cap in base64_caps.items():
        if name == "approval_inputs_bytes":
            continue
        over = "A" * _base64_length(cap + 3)
        with pytest.raises(ValueError, match="bounded"):
            _bytes(over, name, cap)
    worst = sum(_base64_length(cap) for cap in base64_caps.values())
    assert worst > MAX_CONTENT_LENGTH_BYTES
    # Typical (sizes justified beside the JavaScript test): events at the cap, a 384 KiB
    # checkpoint, a 256 KiB file write in the batch (tool batch, frozen input and approval
    # inputs), 1 MiB of history, and 512 KiB for the JSON-RPC envelope and small fields.
    typical = (_base64_length(MAX_CANONICAL_EVENTS_BYTES) + _base64_length(384 * 1024)
               + 3 * _base64_length(256 * 1024) + 1024 * 1024 + 512 * 1024)
    assert typical <= MAX_CONTENT_LENGTH_BYTES
