import unittest
import uuid

from server.worker.protocol import (
    MAX_ENV_VALUE_BYTES,
    MAX_ENV_VARS,
    ProtocolError,
    decode_envelope,
    encode_envelope,
    validate_request,
)


def request(operation="status", **extra):
    value = {"schema_version": 1, "request_id": str(uuid.uuid4()), "operation": operation}
    value.update(extra)
    return value


class ProtocolTests(unittest.TestCase):
    def test_authenticated_round_trip_and_exact_envelope_keys(self):
        key = b"k" * 32
        value = request()
        frame = encode_envelope(value, key)
        self.assertEqual(decode_envelope(frame, key), value)
        self.assertEqual(set(__import__("json").loads(frame)), {"payload", "mac"})

    def test_tampering_and_unknown_request_keys_rejected(self):
        key = b"k" * 32
        frame = encode_envelope(request(), key)
        frame = frame.replace(b'"mac":"', b'"mac":"0', 1)
        with self.assertRaises(ProtocolError):
            decode_envelope(frame, key)
        with self.assertRaises(ProtocolError):
            validate_request({**request(), "extra": True})

    def test_submit_requires_bounded_relative_cwd_and_timeout(self):
        common = {
            "incarnation": str(uuid.uuid4()),
            "job_id": str(uuid.uuid4()),
            "command": "printf ok",
            "cwd": ".",
            "input_root": ".",
            "timeout_seconds": 1,
        }
        self.assertEqual(validate_request(request("submit", **common))["cwd"], ".")
        with self.assertRaises(ProtocolError):
            validate_request(request("submit", **{**common, "cwd": "../escape"}))
        with self.assertRaises(ProtocolError):
            validate_request(request("submit", **{**common, "timeout_seconds": 0.01}))

    def test_submit_takes_an_optional_bounded_env_and_no_other_request_does(self):
        common = dict(incarnation=str(uuid.uuid4()), job_id=str(uuid.uuid4()),
                      command="printf ok", cwd=".", input_root=".", timeout_seconds=1)
        accepted = validate_request(request("submit", **common, env={"APP_ENV": "dev", "_x1": ""}))
        self.assertEqual(accepted["env"], {"APP_ENV": "dev", "_x1": ""})
        self.assertNotIn("env", validate_request(request("submit", **common)))
        bad = [
            {}, [], "A=1", {"A": 1}, {"BAD NAME": "1"}, {"1A": "1"}, {"A": "x\x00y"}, {"A\n": "1"},
            {"A": "x" * (MAX_ENV_VALUE_BYTES + 1)},
            {f"V{index}": "1" for index in range(MAX_ENV_VARS + 1)},
            {f"V{index}": "x" * MAX_ENV_VALUE_BYTES for index in range(9)},
        ]
        for env in bad:
            with self.assertRaises(ProtocolError):
                validate_request(request("submit", **common, env=env))
        for operation in ("status", "cancel", "output"):
            fields = {} if operation == "status" else dict(
                incarnation=common["incarnation"], job_id=common["job_id"],
                **({"after_seq": 0} if operation == "output" else {}))
            validate_request(request(operation, **fields))
            with self.assertRaises(ProtocolError):
                validate_request(request(operation, **fields, env={"A": "1"}))

    def test_submit_requires_valid_input_root(self):
        common = dict(incarnation=str(uuid.uuid4()), job_id=str(uuid.uuid4()),
                      command="true", cwd=".", timeout_seconds=1)
        with self.assertRaisesRegex(ProtocolError, "request_keys_not_exact"):
            validate_request(request("submit", **common))
        for root in ("..", "a/../b", "/abs", "a\\b", "", "c:x", "a//b", "a/./b",
                     "x" * 1025, "/".join(["a"] * 33), "a\x00b"):
            with self.subTest(root=root), self.assertRaises(ProtocolError):
                validate_request(request("submit", **common, input_root=root))
        for root in (".", "projects/a"):
            self.assertEqual(validate_request(request("submit", **common, input_root=root))
                             ["input_root"], root)

    def test_output_request_has_exact_keys_and_a_non_negative_integer_cursor(self):
        common = dict(incarnation=str(uuid.uuid4()), job_id=str(uuid.uuid4()), after_seq=0)
        self.assertEqual(validate_request(request("output", **common))["after_seq"], 0)
        self.assertEqual(validate_request(request("output", **{**common, "after_seq": 7}))
                         ["after_seq"], 7)
        for extra in ({"extra": 1}, {"command": "true"}):
            with self.subTest(extra=extra), self.assertRaisesRegex(
                    ProtocolError, "request_keys_not_exact"):
                validate_request(request("output", **common, **extra))
        for missing in common:
            with self.subTest(missing=missing), self.assertRaisesRegex(
                    ProtocolError, "request_keys_not_exact"):
                validate_request(request("output", **{k: v for k, v in common.items()
                                                      if k != missing}))
        for bad in (-1, 1.5, "1", None, True, 2**53, float("nan")):
            with self.subTest(after_seq=bad), self.assertRaisesRegex(
                    ProtocolError, "after_seq_invalid"):
                validate_request(request("output", **{**common, "after_seq": bad}))
        for field in ("incarnation", "job_id"):
            with self.subTest(field=field), self.assertRaises(ProtocolError):
                validate_request(request("output", **{**common, field: "not-a-uuid"}))


if __name__ == "__main__":
    unittest.main()
