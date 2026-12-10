"""AI-015 本地测试入口：用指定解释器运行 `python run_tests.py`。

覆盖：
  1. 随题样例 (a=False,b=False,seed=13)：rank0 全表前四项与题面逐项相同；
  2. 多组 (a,b,seed) 双独立进程端到端：rank0 输出与 fixture.reference 逐项相同；
  3. 抵消行语义：梯度和恰好为 0 的触碰行仍有记录，区别于从未触碰的行；
  4. 资源：rank1->rank0 单批应用消息有效载荷（含 int64 长度字）<= 8192 字节，
     并核对实际字节读数与协议公式 8 + 24*k 一致；反向通道仅 1 个 int64 同步字；
  5. 分片隔离：每个进程只构造自己 rank 的样本，且两片分别与参考程序对应分片
     逐笔相同（RNG 消费顺序对齐）；
  6. 两个独立 OS 进程 + Gloo（通过 subprocess 启动 solution.py 两个 rank）。
"""

import json
import os
import socket
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
PYTHON = sys.executable
SOLUTION = os.path.join(HERE, "solution.py")
FIXTURE = os.path.join(HERE, "fixture.py")

sys.path.insert(0, HERE)
import solution  # noqa: E402

# 以独立模块方式加载随题 fixture（保留原始材料，不改动）。
import importlib.util  # noqa: E402

_spec = importlib.util.spec_from_file_location("fixture_ai015", FIXTURE)
fixture = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(fixture)


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def launch_two_processes(a, b, seed):
    """启动两个独立 OS 进程（各持自己的 rank 分片），Gloo 通信，返回输出目录。"""
    out_dir = tempfile.mkdtemp(prefix="ai015_run_")
    port = free_port()
    common = [
        PYTHON,
        "-I",
        SOLUTION,
        "--a",
        str(int(a)),
        "--b",
        str(int(b)),
        "--seed",
        str(seed),
        "--master-addr",
        "127.0.0.1",
        "--master-port",
        str(port),
        "--out-dir",
        out_dir,
    ]
    env = dict(os.environ)
    env["OMP_NUM_THREADS"] = "1"
    procs = [
        subprocess.Popen(
            common + ["--rank", str(r)],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        for r in (0, 1)
    ]
    outputs = []
    for p in procs:
        stdout, stderr = p.communicate(timeout=90)
        outputs.append((p.returncode, stdout, stderr))
    for rank, (rc, stdout, stderr) in enumerate(outputs):
        assert rc == 0, f"rank{rank} failed rc={rc}\nSTDOUT:\n{stdout}\nSTDERR:\n{stderr}"
    return out_dir, outputs


def read_json(path):
    with open(path) as f:
        return json.load(f)


class TestAI015(unittest.TestCase):
    def test_01_sample_exact(self):
        """题面样例：结果总项数与前四项逐项相同。"""
        out_dir, _ = launch_two_processes(False, False, 13)
        result = read_json(os.path.join(out_dir, "result_rank0.json"))
        expected_head = [[0, -1, 100002], [1, -7, 100007], [2, -3, 100012], [3, -1, 100013]]
        self.assertEqual(len(result), 4)
        self.assertEqual(result[:4], expected_head)
        # 与 fixture.reference 完整参考逐项相同。
        self.assertEqual(result, fixture.reference(fixture.make(False, False, 13)))

    def test_02_e2e_matches_reference_matrix(self):
        """多形状参数下，两个独立 Gloo 进程的 rank0 全表与逐笔回放完全一致。"""
        cases = [
            (False, False, 1),
            (False, False, 13),
            (True, False, 7),
            (False, True, 11),
            (True, True, 2),
            (True, True, 42),
            (True, True, 100),
            (True, True, 999),
        ]
        for a, b, seed in cases:
            with self.subTest(a=a, b=b, seed=seed):
                out_dir, _ = launch_two_processes(a, b, seed)
                result = read_json(os.path.join(out_dir, "result_rank0.json"))
                expected = fixture.reference(fixture.make(a, b, seed))
                self.assertEqual(result, expected)
                # 全表按行号升序。
                rows = [r[0] for r in result]
                self.assertEqual(rows, sorted(rows))

    def test_03_canceled_row_still_recorded(self):
        """梯度恰好抵消的行仍保留记录（和为 0、时刻保留），未触碰行不出现。"""
        # 构造同一行 +2 与 -2 两次触碰，外加一个从未出现的行。
        shard = [
            [[5, 2, 100], [5, -2, 130]],
            [[5, 0, 90]],
        ]
        accum = solution.aggregate(shard)
        self.assertIn(5, accum)
        self.assertEqual(accum[5], [0, 130])  # 抵消但有记录，且保留最近时刻
        self.assertNotIn(9, accum)  # 从未触碰
        triples = solution.to_triples(accum)
        self.assertEqual(triples, [[5, 0, 130]])

        # 端到端：抵消语义经 rank1 聚合、网络传输、rank0 合并后仍成立。
        # 直接验证 merge：rank1 传来抵消行，rank0 本地未触碰该行。
        merged = solution.aggregate([[[0, 1, 5]]])
        out = solution.merge(merged, [[5, 0, 130]])
        self.assertIn([5, 0, 130], out)
        self.assertNotIn(9, [t[0] for t in out])

        # 真实 fixture 数据中的自然抵消：seed=0 时行 2、3 梯度恰好抵消。
        ref_table = fixture.reference(fixture.make(False, False, 0))
        canceled = {r[0]: r for r in ref_table if r[1] == 0}
        self.assertIn(2, canceled)
        self.assertIn(3, canceled)
        self.assertEqual(canceled[2], [2, 0, 100012])
        self.assertEqual(canceled[3], [3, 0, 100013])
        # 双进程端到端：抵消行仍在 rank0 全表中，且与逐笔回放逐项相同。
        out_dir, _ = launch_two_processes(False, False, 0)
        result = read_json(os.path.join(out_dir, "result_rank0.json"))
        self.assertEqual(result, ref_table)
        result_rows = {r[0]: r for r in result}
        self.assertEqual(result_rows[2], [2, 0, 100012])
        self.assertEqual(result_rows[3], [3, 0, 100013])
        # 从未触碰的行（4..10）不得出现。
        self.assertTrue(set(result_rows).issubset(set(range(solution.MAX_ROWS))))
        self.assertTrue(all(r not in result_rows for r in range(4, solution.MAX_ROWS)))

    def test_04_payload_budget_and_protocol(self):
        """资源核对：应用消息有效载荷（含长度通知）<=8192，且字节读数与公式一致。"""
        cases = [(False, False, 13), (True, True, 42), (True, True, 999)]
        for a, b, seed in cases:
            with self.subTest(a=a, b=b, seed=seed):
                out_dir, _ = launch_two_processes(a, b, seed)
                stats = read_json(os.path.join(out_dir, "stats_rank1.json"))

                self.assertEqual(stats["direction"], "rank1->rank0")
                self.assertEqual(len(stats["messages"]), 2)
                length_msg, data_msg = stats["messages"]
                self.assertEqual(length_msg["role"], "int64_length_word")
                self.assertEqual(length_msg["elements"], 1)
                self.assertEqual(length_msg["bytes"], 8)
                self.assertEqual(
                    data_msg["role"], "int64_triples_flat"
                )

                k = data_msg["triples"]
                # 公式核对：长度字 8 字节 + 每三元组 24 字节。
                self.assertEqual(data_msg["elements"], 3 * k)
                self.assertEqual(data_msg["bytes"], 24 * k)
                total = stats["total_application_payload_bytes"]
                self.assertEqual(total, 8 + 24 * k)
                self.assertLessEqual(total, 8192)
                self.assertTrue(stats["within_budget"])
                self.assertEqual(stats["budget_bytes"], 8192)

                # 反向通道只作同步：恰好 1 个 int64、8 字节、无样本。
                rev = stats["reverse_channel"]
                self.assertEqual(rev["direction"], "rank0->rank1")
                self.assertEqual(rev["elements"], 1)
                self.assertEqual(rev["bytes"], 8)
                self.assertIn("sync", rev["role"])

                # 全局行号约定上限 11 -> 理论最坏载荷 272 字节，仍远低于预算。
                self.assertLessEqual(k, solution.MAX_ROWS)
                self.assertLessEqual(8 + 24 * solution.MAX_ROWS, 8192)

    def test_05_shard_isolation_and_rng_parity(self):
        """两端只持自己的分片；两片与参考程序对应分片逐笔相同。"""
        for a, b, seed in [(False, False, 13), (True, True, 42), (True, False, 5)]:
            with self.subTest(a=a, b=b, seed=seed):
                ref_shards = fixture.make(a, b, seed)
                for rank in (0, 1):
                    local = solution.make_shard(a, b, seed, rank)
                    self.assertEqual(local, ref_shards[rank])
                # 两片形状不同且不共享：rank1 每行少一个元素（n-rank）。
                m, n = solution.dims(a, b, seed)
                self.assertEqual(len(ref_shards[0][0]), n)
                self.assertEqual(len(ref_shards[1][0]), n - 1)
                # 单 rank 只生成一片，函数无任何跨 rank 数据访问。
                self.assertEqual(len(solution.make_shard(a, b, seed, 0)), m)

    def test_06_two_independent_processes(self):
        """确认端到端确实由两个独立 OS 进程承载，且均正常退出并各自打印结果。"""
        out_dir, outputs = launch_two_processes(False, False, 13)
        self.assertEqual(len(outputs), 2)
        for rank, (rc, stdout, _stderr) in enumerate(outputs):
            self.assertEqual(rc, 0)
            self.assertTrue(stdout.strip(), f"rank{rank} produced no output")
        # 两个进程各自打印；rank0 打印全表 JSON，rank1 打印统计 JSON。
        rank0_print = json.loads(outputs[0][1])
        rank1_print = json.loads(outputs[1][1])
        self.assertIsInstance(rank0_print, list)
        self.assertIn("rank1_stats", rank1_print)
        # 两个进程写出的工件文件齐全。
        self.assertTrue(os.path.exists(os.path.join(out_dir, "result_rank0.json")))
        self.assertTrue(os.path.exists(os.path.join(out_dir, "stats_rank1.json")))


if __name__ == "__main__":
    unittest.main(verbosity=2)
