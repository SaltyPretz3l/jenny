import re
from datetime import UTC, datetime, timedelta

from sidecar.ai.memory.datetime_utils import utc_now_iso_ms


def test_utc_now_iso_ms_uses_milliseconds_and_z_suffix() -> None:
    value = utc_now_iso_ms()

    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", value)


def test_utc_now_iso_ms_is_current_utc_time() -> None:
    before = datetime.now(UTC) - timedelta(seconds=1)
    parsed = datetime.fromisoformat(utc_now_iso_ms().replace("Z", "+00:00"))
    after = datetime.now(UTC) + timedelta(seconds=1)

    assert before <= parsed <= after
