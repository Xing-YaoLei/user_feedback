"""模块命令行入口与持久化查询子命令的可重复断言。"""

from __future__ import annotations

import contextlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
import sys
from pathlib import Path

# 兼容 discover / 单模块 dotted / 直接运行文件三种启动方式。
_TESTS_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(_TESTS_DIR))
sys.path.insert(0, str(_TESTS_DIR.parent))

from broker_redeliver.cli import main  # noqa: E402
from support import PROJECT_ROOT, TESTS_DIR  # noqa: E402


class CliDemoTests(unittest.TestCase):
    def test_demo_command_prints_full_requirement_walkthrough(self) -> None:
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            code = main(["demo"])
        self.assertEqual(code, 0)
        output = buffer.getvalue()

        expected_markers = [
            "PUB-ORDER-223",
            "dr-notify-001",
            "dr-settle-001",
            "DOWNSTREAM_TIMEOUT",
            "REQ-DEMO-0001",
            "RCPT-REQ-DEMO-0001",
            "queue.notify.v2",
            "q.notify.v2",
            "broker-msg-0001",
            "duplicate=True",
            "subscription_revoked",
            "auto_retry_in_progress",
            "收到 1 条",
            "按各自记录结算",
        ]
        for marker in expected_markers:
            self.assertIn(marker, output, f"演示输出缺少关键内容: {marker}")

    def test_module_entry_runs_as_subprocess(self) -> None:
        proc = subprocess.run(
            [sys.executable, "-B", "-m", "broker_redeliver", "demo"],
            cwd=str(PROJECT_ROOT),
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        self.assertIn("REQ-DEMO-0001", proc.stdout)
        self.assertIn("subscription_revoked", proc.stdout)
        self.assertIn("auto_retry_in_progress", proc.stdout)
        self.assertIn("q.notify.v2", proc.stdout)


class CliQueryTests(unittest.TestCase):
    def test_demo_with_json_receipts_then_query_subcommand(self) -> None:
        with tempfile.TemporaryDirectory(dir=str(TESTS_DIR)) as tmp_name:
            runtime_dir = Path(tmp_name) / "runtime"

            demo_buffer = io.StringIO()
            with contextlib.redirect_stdout(demo_buffer):
                demo_code = main(["demo", "--json-receipts", "--runtime-dir", str(runtime_dir)])
            self.assertEqual(demo_code, 0, demo_buffer.getvalue())

            receipts_file = runtime_dir / "receipts.json"
            self.assertTrue(receipts_file.exists())

            query_buffer = io.StringIO()
            with contextlib.redirect_stdout(query_buffer):
                query_code = main(
                    [
                        "query",
                        "--receipts-file",
                        str(receipts_file),
                        "--request-id",
                        "REQ-DEMO-0001",
                    ]
                )
            self.assertEqual(query_code, 0)
            receipt_data = json.loads(query_buffer.getvalue())
            self.assertEqual(receipt_data["request_id"], "REQ-DEMO-0001")
            self.assertEqual(receipt_data["record_id"], "dr-notify-001")
            self.assertEqual(receipt_data["subscription_id"], "sub-notify-001")
            self.assertEqual(receipt_data["resolved_queue_alias"], "queue.notify.v2")
            self.assertEqual(receipt_data["target_queue"], "q.notify.v2")
            self.assertEqual(receipt_data["status"], "dispatched")

            # 查询不存在的请求返回退出码 1。
            missing_buffer = io.StringIO()
            with contextlib.redirect_stdout(missing_buffer):
                missing_code = main(
                    [
                        "query",
                        "--receipts-file",
                        str(receipts_file),
                        "--request-id",
                        "REQ-NOT-THERE",
                    ]
                )
            self.assertEqual(missing_code, 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
