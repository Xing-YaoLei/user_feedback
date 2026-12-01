"""Tests for package entry points, public exports and the runnable demo."""

from __future__ import annotations

import contextlib
import io
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class PublicApiTests(unittest.TestCase):
    def test_package_exports_core_types(self) -> None:
        import service_catalog as sc

        for name in [
            "ServiceCatalog",
            "FakeClock",
            "SystemClock",
            "SequentialIdGenerator",
            "UuidIdGenerator",
            "Prefix",
            "TimeWindow",
            "Delegation",
            "Registration",
            "InstanceIdentity",
            "RemovalEvent",
            "RecordingObserver",
            "InMemoryRepository",
            "PrefixOutOfScope",
            "ValidityOutOfScope",
            "DelegationRevoked",
        ]:
            self.assertTrue(hasattr(sc, name), f"service_catalog missing {name}")

    def test_top_level_catalog_alias_module(self) -> None:
        import catalog as top_catalog

        self.assertIs(top_catalog.ServiceCatalog, __import__("service_catalog").ServiceCatalog)
        self.assertTrue(hasattr(top_catalog, "FakeClock"))

    def test_facade_aliases_are_callable(self) -> None:
        from service_catalog import ServiceCatalog

        cat = ServiceCatalog()
        for name in [
            "assign_prefix",
            "allocate_prefix",
            "delegate",
            "sub_delegate",
            "grant_delegation",
            "register",
            "register_instance",
            "discover",
            "query_endpoints",
            "revoke_delegation",
            "revoke",
            "add_observer",
            "subscribe",
            "sweep_expired",
        ]:
            self.assertTrue(callable(getattr(cat, name)), name)

    def test_demo_main_runs_in_process(self) -> None:
        from service_catalog import __main__ as demo_module

        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            code = demo_module.main(["demo"])
        output = buffer.getvalue()
        self.assertEqual(code, 0)
        self.assertIn("服务目录委托链演示", output)
        self.assertIn("reg-oncall-old", output)
        self.assertIn("reg-oncall-new", output)
        self.assertIn("演示完成", output)
        # The demo's own assertions must have held: survivor + re-registered.
        self.assertIn("reg-team-direct", output)

    def test_module_entry_subprocess(self) -> None:
        proc = subprocess.run(
            [sys.executable, "-B", "-m", "service_catalog", "demo"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=120,
        )
        self.assertEqual(
            proc.returncode,
            0,
            msg=f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}",
        )
        self.assertIn("演示完成", proc.stdout)

    def test_module_help(self) -> None:
        proc = subprocess.run(
            [sys.executable, "-B", "-m", "service_catalog", "--help"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(proc.returncode, 0)
        self.assertIn("用法", proc.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=2)
