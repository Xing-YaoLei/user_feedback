"""End-to-end scenario tests: the built-in demo and the ``python -m`` CLI."""

import contextlib
import io
import subprocess
import sys
import unittest
from pathlib import Path

from service_discovery.demo import run_demo

PROJECT_ROOT = Path(__file__).resolve().parents[1]


class TestBuiltInDemo(unittest.TestCase):
    def test_run_demo_passes_all_invariants(self):
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            exit_code = run_demo(out=buffer.write)
        output = buffer.getvalue()
        self.assertEqual(exit_code, 0, msg=output)
        # The headline distinction must be visible in the narrative output.
        self.assertIn("UNKNOWN", output)
        self.assertIn("late_response", output)
        self.assertIn("timeout", output)
        self.assertIn("所有场景断言通过", output)
        # The demo itself asserts the headline race never caches an empty.
        self.assertIn("[PASS] 部分失败没有写入任何负缓存", output)


class TestCliEntryPoint(unittest.TestCase):
    def test_demo_module_entry(self):
        proc = subprocess.run(
            [sys.executable, "-B", "-m", "service_discovery", "demo"],
            cwd=PROJECT_ROOT,
            capture_output=True,
            text=True,
            timeout=120,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr + proc.stdout)
        self.assertIn("所有场景断言通过", proc.stdout)

    def test_parse_subcommand_with_argument(self):
        payload = '{"shard_id":"cli-a","dir_version":2,"status":"empty"}'
        proc = subprocess.run(
            [sys.executable, "-B", "-m", "service_discovery", "parse", payload],
            cwd=PROJECT_ROOT,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        self.assertIn("'shard_id': 'cli-a'", proc.stdout)
        self.assertIn("'status': 'empty'", proc.stdout)

    def test_parse_subcommand_from_stdin_rejects_bad_json(self):
        good = subprocess.run(
            [sys.executable, "-B", "-m", "service_discovery", "parse"],
            cwd=PROJECT_ROOT,
            input='{"shard_id":"a","dir_version":1,"instances":[]}',
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(good.returncode, 0, msg=good.stderr)
        self.assertIn("'status': 'empty'", good.stdout)

        bad = subprocess.run(
            [sys.executable, "-B", "-m", "service_discovery", "parse"],
            cwd=PROJECT_ROOT,
            input="{broken",
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(bad.returncode, 1)
        self.assertIn("PARSE_ERROR", bad.stderr)

    def test_unknown_subcommand_usage_exit_2(self):
        proc = subprocess.run(
            [sys.executable, "-B", "-m", "service_discovery", "frobnicate"],
            cwd=PROJECT_ROOT,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(proc.returncode, 2)
        self.assertIn("usage:", proc.stderr)


if __name__ == "__main__":
    unittest.main()
