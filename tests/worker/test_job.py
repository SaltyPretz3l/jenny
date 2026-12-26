import base64
import os
import subprocess
import sys
import tempfile
import unittest
from functools import partial
from unittest.mock import patch

from server.worker import job
from server.worker.job import OUTPUT_LIMIT, JobResult, OutputBuffer, _job_entry_code, run_command


class JobTests(unittest.TestCase):
    def test_fixed_helper_entrypoint_compiles(self):
        compile(_job_entry_code(), "<worker-helper>", "exec")

    @unittest.skipUnless(sys.platform == "linux" and os.geteuid() == 0,
                         "starting a job as the job user needs root on Linux")
    def test_foreground_command_and_output_bound(self):
        def popen(argv, **kwargs):
            # The container starts the supervisor with no-new-privileges; the job refuses without it.
            return subprocess.Popen(argv, preexec_fn=job._set_no_new_privs, **kwargs)  # noqa: PLW1509

        with tempfile.TemporaryDirectory() as root:
            os.chown(root, job.DEFAULT_UID, job.DEFAULT_GID)
            # Synced mode: a copy job reads the container's fixed /inputs mount.
            run = partial(run_command, timeout_seconds=10, workspace_root=root, mode="synced", popen=popen)
            result = run("printf hello; id -u >&2", ".")
            self.assertEqual((result.status, result.stdout, result.stderr), ("completed", "hello", "10001\n"))
            bounded = run("head -c 5000 /dev/zero | tr '\\0' x", ".", output_limit=100)
            self.assertTrue(bounded.output_truncated)
            self.assertEqual(bounded.stdout, "x" * 100)

    def test_job_environment_keeps_the_fixed_base_and_refuses_shell_and_loader_names(self):
        base = job._job_environment()
        self.assertEqual(sorted(base), ["HOME", "LANG", "LC_ALL", "PATH"])
        env = job._job_environment({
            "APP_ENV": "dev", "PATH": "/evil", "HOME": "/root", "LD_PRELOAD": "x.so",
            "BASH_ENV": "/x", "ENV": "/x", "IFS": ",", "JENNY_TOKEN": "t",
            "BASH_FUNC_ls%%": "() { :; }", "BAD NAME": "1",
            "NUL": "a\x00b", "NUMBER": 7,
        })
        self.assertEqual(env, {**base, "APP_ENV": "dev"})
        many = job._job_environment(
            {f"V{index}": "1" for index in range(job.MAX_JOB_ENV_VARS + 10)})
        self.assertEqual(len(many), job.MAX_JOB_ENV_VARS + len(base))

    def test_run_command_hands_the_extra_variables_to_the_job_process_only(self):
        seen = {}

        def popen(argv, **kwargs):
            seen["argv"], seen["env"] = argv, kwargs["env"]
            raise OSError("stop here")

        with patch.object(job.os, "name", "posix"):
            result = run_command("true", ".", timeout_seconds=1, popen=popen,
                                 extra_env={"APP_ENV": "dev", "PATH": "/evil"})
        self.assertEqual(result.reason, "start_failed")
        self.assertEqual(seen["env"]["APP_ENV"], "dev")
        self.assertEqual(seen["env"]["PATH"], job._job_environment()["PATH"])
        self.assertFalse(any("dev" == part for part in seen["argv"]))

    def test_result_record_is_wire_ready(self):
        result = JobResult("cancelled", None, "", "", False, "cancelled")
        record = result.record(
            "00000000-0000-0000-0000-000000000000", "00000000-0000-0000-0000-000000000001"
        )
        self.assertEqual(record["status"], "cancelled")
        self.assertIsNone(record["exit_code"])

    def test_run_command_input_root_plumbing(self):
        if os.name != "posix":
            self.assertEqual(run_command("true", ".", input_root="a", timeout_seconds=1).reason,
                             "linux_required")
            return
        for root in (".", "projects/a"):
            with self.subTest(root=root), patch("server.worker.job.subprocess.Popen") as popen:
                popen.side_effect = OSError("no child")
                run_command("true", "nested", input_root=root, timeout_seconds=1, popen=popen)
                self.assertEqual(popen.call_args.args[0][-6:-2],
                                 ["true", "nested", root, "/workspace"])
                self.assertEqual(popen.call_args.args[0][-1], "copy")

    def _job_entry(self, mode):
        argv = ["helper", "true", "nested", "projects/a", "/workspace", "9", mode]
        self.assertEqual(job.JOB_ARG_COUNT, len(argv))
        with patch.object(os.sys, "argv", argv), patch.object(job, "resource") as resource_mock, \
             patch.object(job, "_verify_job_identity", return_value=True), \
             patch.object(job, "snapshot_inputs") as snapshot, \
             patch.object(os, "chdir") as chdir, patch.object(os, "set_inheritable"), \
             patch.object(os, "write"), patch.object(os, "close"), patch.object(os, "open"), \
             patch.object(os, "execve") as execve, \
             patch.object(os, "_exit", side_effect=RuntimeError):
            try:
                job.job_entry()
            except RuntimeError:
                pass
            return snapshot, chdir, resource_mock, execve

    def test_job_entry_snapshots_input_root_and_uses_project_cwd(self):
        snapshot, chdir, resource_mock, _ = self._job_entry("copy")
        snapshot.assert_called_once_with("/inputs", "/workspace", subpath="projects/a")
        chdir.assert_called_once_with(os.path.abspath("/workspace/nested"))
        self.assertTrue(resource_mock.setrlimit.called)

    def test_synced_job_entry_uses_the_persistent_mirror_without_copying(self):
        snapshot, chdir, _, execve = self._job_entry("synced")
        snapshot.assert_not_called()
        chdir.assert_called_once_with(os.path.abspath("/workspace/nested"))
        self.assertTrue(execve.called)

    def test_unknown_job_mode_never_execs(self):
        snapshot, _, _, execve = self._job_entry("live")
        snapshot.assert_not_called()
        execve.assert_not_called()

    def _drain(self, buffer):
        chunks, cursor = [], 0
        while True:
            page = buffer.pull(cursor)
            chunks += [(c["seq"], c["stream"], base64.b64decode(c["data_b64"]))
                       for c in page["chunks"]]
            if not page["chunks"]:
                return chunks, page
            cursor = page["next_seq"]

    def test_output_buffer_never_holds_more_than_the_result_keeps(self):
        buffer = OutputBuffer("job", limit=1000)
        for index in range(30):
            buffer.append("stdout" if index % 2 else "stderr", b"x" * 100)
        chunks, _ = self._drain(buffer)
        self.assertEqual(sum(len(data) for _, _, data in chunks), 1000)
        self.assertEqual([seq for seq, _, _ in chunks], list(range(1, len(chunks) + 1)))
        full = OutputBuffer("job")
        for _ in range(8):
            full.append("stdout", b"y" * 65536)
        self.assertEqual(sum(len(data) for _, _, data in self._drain(full)[0]), OUTPUT_LIMIT)

    def test_output_buffer_merges_only_unpulled_tail_chunks(self):
        buffer = OutputBuffer("job")
        buffer.append("stdout", b"ab")
        buffer.append("stdout", b"cd")
        buffer.append("stderr", b"ef")
        first = buffer.pull(0)
        self.assertEqual([(c["seq"], base64.b64decode(c["data_b64"])) for c in first["chunks"]],
                         [(1, b"abcd"), (2, b"ef")])
        buffer.append("stderr", b"gh")  # the tail was handed out, so it must stay unchanged
        later = buffer.pull(first["next_seq"])
        self.assertEqual([(c["seq"], base64.b64decode(c["data_b64"])) for c in later["chunks"]],
                         [(3, b"gh")])
        buffer.append("stderr", b"i")  # the served tail is closed, so this starts chunk 4
        buffer.append("stderr", b"k")  # unpulled tail: merges
        buffer.append("stderr", b"j" * 65536)  # would pass 64 KiB: new chunk, none oversized
        chunks, _ = self._drain(buffer)
        self.assertEqual([seq for seq, _, _ in chunks], [1, 2, 3, 4, 5])
        self.assertEqual([chunks[2][2], chunks[3][2]], [b"gh", b"ik"])
        self.assertTrue(all(len(data) <= 64 * 1024 for _, _, data in chunks))

    def test_output_buffer_pull_pages_and_done_flag(self):
        buffer = OutputBuffer("job")
        self.assertEqual(buffer.pull(0), {"job_id": "job", "chunks": [], "next_seq": 0,
                                          "done": False})
        for stream in ("stdout", "stderr", "stdout"):
            buffer.append(stream, b"z" * 40000)
        page = buffer.pull(0)
        self.assertEqual([c["seq"] for c in page["chunks"]], [1])  # 2 * 40000 > 64 KiB
        buffer.finish()
        buffer.append("stdout", b"late")  # nothing is appended after the job finished
        self.assertFalse(buffer.pull(0)["done"])
        self.assertFalse(buffer.pull(1)["done"])
        self.assertEqual(buffer.pull(1)["chunks"][0]["seq"], 2)
        done = buffer.pull(2)
        self.assertEqual((done["next_seq"], done["done"]), (3, True))
        self.assertEqual(buffer.pull(9), {"job_id": "job", "chunks": [], "next_seq": 9,
                                          "done": True})

    @unittest.skipUnless(os.name == "posix", "the selector loop needs POSIX pipes")
    def test_run_command_reports_exactly_the_bytes_it_kept(self):
        class FakeProcess:
            def __init__(self, out_r, err_r):
                self.stdout = os.fdopen(out_r, "rb", buffering=0)
                self.stderr = os.fdopen(err_r, "rb", buffering=0)

            def poll(self):
                return 0

        def fake_popen(argv, **_kwargs):
            os.write(int(argv[-2]), b"ready")
            out_r, out_w = os.pipe()
            err_r, err_w = os.pipe()
            os.write(out_w, b"a" * 100)
            os.write(err_w, b"b" * 100)
            os.close(out_w)
            os.close(err_w)
            return FakeProcess(out_r, err_r)

        seen = {"stdout": b"", "stderr": b""}

        def collect(stream, data):
            seen[stream] += data

        result = run_command("true", ".", timeout_seconds=2, output_limit=150,
                             popen=fake_popen, on_output=collect)
        self.assertEqual(result.status, "output_limit")
        self.assertEqual(seen["stdout"], result.stdout.encode())
        self.assertEqual(seen["stderr"], result.stderr.encode())
        self.assertEqual(len(seen["stdout"]) + len(seen["stderr"]), 150)


if __name__ == "__main__":
    unittest.main()
