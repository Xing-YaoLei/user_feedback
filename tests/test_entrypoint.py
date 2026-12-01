"""End-to-end checks for the callable module entry point."""

from __future__ import annotations

import json
import pathlib
import subprocess
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent


class ModuleEntryPointTests(unittest.TestCase):
    def run_module(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, "-B", "-m", "leasecoord", *args],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )

    def test_json_entry_reports_exact_publish_times_and_values(self) -> None:
        proc = self.run_module("--json")
        self.assertEqual(
            proc.returncode, 0,
            msg=f"stderr:\n{proc.stderr}\nstdout:\n{proc.stdout}",
        )
        report = json.loads(proc.stdout)
        self.assertEqual(report["publish_times"], {"round1": 10.0, "round2": 21.0})
        self.assertEqual(report["final_generation"], 2)
        self.assertEqual(report["final_value"], "v2")
        labels = [cp["label"] for cp in report["checkpoints"]]
        self.assertIn("15_late_gen0_ack_during_round2", labels)
        self.assertIn("22_final_all_on_gen2", labels)

    def test_quiet_entry_prints_summary(self) -> None:
        proc = self.run_module("--quiet")
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        self.assertIn("t=10", proc.stdout)
        self.assertIn("t=21", proc.stdout)
        self.assertIn("v2", proc.stdout)
        self.assertIn("mixed_ack_and_expiry", proc.stdout)

    def test_default_entry_prints_timeline(self) -> None:
        proc = self.run_module()
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        self.assertIn("LEASE GENERATION DRAIN SCENARIO", proc.stdout)
        self.assertIn("publication_published", proc.stdout)
        self.assertIn("late_after_expiry", proc.stdout)

    def test_help_lists_options(self) -> None:
        proc = self.run_module("--help")
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        self.assertIn("--json", proc.stdout)
        self.assertIn("--ttl", proc.stdout)


if __name__ == "__main__":
    unittest.main()
