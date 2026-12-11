"""
AI-20261211-P26 本地测试入口。

用指定解释器运行：
    /Users/.../runtime/bin/python -I run_tests.py

覆盖：
  1. 样例生成器回放（P26.watermarks），与 question.json 的 12 条预期事件逐项比对；
  2. 任意分块（逐字节、定长、随机、跨行）喂入，事件与字节偏移必须完全一致；
  3. 同一 feed 块覆盖多个完成时点时一次按序返回；
  4. 空闲（空字节 / None / 空串）不推动状态；
  5. 严格大于：ts == min(wm) 的事件暂不兑现；
  6. 兑现顺序按 (ts, road)，与到达顺序无关；同时刻按路号；
  7. 一路水位晚到时，整批可兑现事件在该行一次吐出；
  8. 水位单调，回退/相等的水位不改变兑现面；
  9. finish() 处理无换行收尾的末行；
 10. 多组 (n, seed) 与生成器自带标准结果一致。
"""

import base64
import importlib.util
import json
import os
import random
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))


def _load_module(name, filename):
    spec = importlib.util.spec_from_file_location(
        name, os.path.join(HERE, filename))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


P26 = _load_module("P26_baseline", "P26.py")
solution = _load_module("solution_mod", "solution.py")
WatermarkStream = solution.WatermarkStream
process = solution.process


def feed_in_chunks(data, chunk_sizes):
    """按给定每块大小序列喂入，返回 (每块返回列表拼接, 流对象)。"""
    stream = WatermarkStream()
    got = []
    pos = 0
    i = 0
    while pos < len(data):
        size = chunk_sizes[i % len(chunk_sizes)]
        i += 1
        size = max(1, size)
        got.extend(stream.feed(data[pos:pos + size]))
        pos += size
    return got, stream


class SampleReplayTests(unittest.TestCase):
    """question.json 公开样例：249 字节、12 个事件。"""

    @classmethod
    def setUpClass(cls):
        with open(os.path.join(HERE, "question.json"), encoding="utf-8") as f:
            cls.question = json.load(f)
        cls.pack = P26.watermarks(random.Random(17), 4)
        cls.expected = cls.pack.events

    def test_total_size_and_count(self):
        self.assertEqual(len(self.pack.data),
                         self.question["随题样例"]["样例字节数"])
        self.assertEqual(len(self.pack.events),
                         self.question["随题样例"]["事件数"])

    def test_matches_question_preview(self):
        self.assertEqual(self.expected,
                         self.question["随题样例"]["事件预览"])

    def test_whole_stream(self):
        stream = WatermarkStream()
        emitted = stream.feed(bytes(self.pack.data))
        self.assertEqual(emitted, self.expected)
        self.assertEqual(stream.events, self.expected)
        self.assertEqual(stream.nbytes, len(self.pack.data))

    def test_process_helper_and_cli_payload(self):
        self.assertEqual(process(bytes(self.pack.data)), self.expected)
        payload = json.dumps({
            "wire_base64": base64.b64encode(
                bytes(self.pack.data)).decode("ascii")
        }).encode()
        data = base64.b64decode(json.loads(payload)["wire_base64"])
        self.assertEqual(process(data), self.expected)


class ChunkInvarianceTests(unittest.TestCase):
    """无论怎么分块，兑现事件与字节偏移必须与整段喂入一致。"""

    @classmethod
    def setUpClass(cls):
        cls.pack = P26.watermarks(random.Random(17), 4)
        cls.data = bytes(cls.pack.data)
        cls.expected = cls.pack.events

    def test_every_fixed_chunk_size(self):
        for size in range(1, 17):
            with self.subTest(chunk=size):
                got, stream = feed_in_chunks(self.data, [size])
                self.assertEqual(got, self.expected)
                self.assertEqual(stream.events, self.expected)
                self.assertEqual(stream.nbytes, len(self.data))

    def test_byte_by_byte_batch_semantics(self):
        # 逐字节喂入时，只有触发行的最后一个字节所在块能拿到事件，
        # 且同批多条事件在该块一次按序返回。
        stream = WatermarkStream()
        collected = []
        batch_sizes = []
        for i, b in enumerate(self.data, 1):
            emitted = stream.feed(bytes([b]))
            if emitted:
                batch_sizes.append((i, len(emitted)))
                collected.extend(emitted)
        self.assertEqual(collected, self.expected)
        # 样例 8 个触发点，其中 4 个点一次吐 2 条、4 个点吐 1 条
        trigger_offsets = [off for off, _ in self.expected]
        self.assertEqual([off for off, _ in batch_sizes],
                         sorted(set(trigger_offsets)))
        self.assertEqual([n for _, n in batch_sizes],
                         [trigger_offsets.count(off)
                          for off in sorted(set(trigger_offsets))])

    def test_random_chunkings(self):
        rng = random.Random(20261212)
        for trial in range(50):
            sizes = [rng.randrange(1, 30) for _ in range(40)]
            with self.subTest(trial=trial):
                got, stream = feed_in_chunks(self.data, sizes)
                self.assertEqual(got, self.expected)
                self.assertEqual(stream.events, self.expected)

    def test_split_exactly_on_each_boundary(self):
        # 在每个可能的字节位置切成两段，结果都必须一致。
        for cut in range(1, len(self.data)):
            stream = WatermarkStream()
            got = stream.feed(self.data[:cut])
            got += stream.feed(self.data[cut:])
            self.assertEqual(got, self.expected)

    def test_str_input_equivalent(self):
        stream = WatermarkStream()
        emitted = stream.feed(self.data.decode("ascii"))
        self.assertEqual(emitted, self.expected)


class IdleTests(unittest.TestCase):
    """空闲不会推动结果变化。"""

    def test_empty_feeds(self):
        pack = P26.watermarks(random.Random(17), 4)
        stream = WatermarkStream()
        self.assertEqual(stream.feed(b""), [])
        self.assertEqual(stream.feed(""), [])
        self.assertEqual(stream.feed(None), [])
        self.assertEqual(stream.nbytes, 0)
        emitted = stream.feed(bytes(pack.data[:40]))
        mid = [e for e in pack.events if e[0] <= 40]
        self.assertEqual(emitted, mid)
        before = list(stream.events)
        self.assertEqual(stream.feed(b""), [])
        self.assertEqual(stream.feed(None), [])
        self.assertEqual(stream.events, before)
        self.assertEqual(stream.nbytes, 40)
        rest = stream.feed(bytes(pack.data[40:]))
        self.assertEqual(mid + rest, pack.events)


class WatermarkSemanticsTests(unittest.TestCase):
    """严格不等、排序、晚到水位、单调性、无换行收尾。"""

    def test_strict_greater_than(self):
        stream = WatermarkStream()
        prefix = (b"E 0 10 5\nE 1 10 7\nW 0 10\n"
                  b"W 1 9\nW 0 11\nW 1 11\n")
        stream.feed(b"E 0 10 5\nE 1 10 7\n")
        self.assertEqual(stream.feed(b"W 0 10\n"), [])   # 10 不严格大于 10
        self.assertEqual(stream.feed(b"W 1 9\n"), [])
        self.assertEqual(stream.watermarks, (10, 9))
        # 一路推到 11，但另一路仍为 9（min=9 < 10 不成立），仍不兑现
        self.assertEqual(stream.feed(b"W 0 11\n"), [])
        emitted = stream.feed(b"W 1 11\n")               # min=11 > 10
        self.assertEqual(
            emitted,
            [[len(prefix), ["final", 10, 0, 5]],
             [len(prefix), ["final", 10, 1, 7]]])        # 同时刻按路号
        self.assertEqual(
            [e[1] for e in emitted],
            [["final", 10, 0, 5], ["final", 10, 1, 7]])

    def test_ordering_by_ts_then_road_regardless_of_arrival(self):
        stream = WatermarkStream()
        lines = (b"E 1 30 9\n"      # 路1 事件先到
                 b"E 0 20 8\n"      # 更早时刻的路0 事件后到
                 b"E 0 10 1\n"
                 b"E 1 10 2\n")
        stream.feed(lines)
        emitted = stream.feed(b"W 0 100\nW 1 100\n")
        self.assertEqual(
            [e[1] for e in emitted],
            [["final", 10, 0, 1],
             ["final", 10, 1, 2],
             ["final", 20, 0, 8],
             ["final", 30, 1, 9]])
        # 两条水位在同一块内：第一条水位后尚不可兑现，第二条后整批吐出
        s2 = WatermarkStream()
        s2.feed(lines)
        self.assertEqual(s2.feed(b"W 0 100\n"), [])
        batch = s2.feed(b"W 1 100\n")
        self.assertEqual(len(batch), 4)

    def test_late_watermark_emits_whole_batch_without_more_rows(self):
        stream = WatermarkStream()
        stream.feed(b"E 0 1 100\nE 1 2 200\nE 0 3 300\nW 0 999\n")
        # 路 0 水位已很高，但路 1 水位从未出现 -> 一个都不兑现
        self.assertEqual(stream.events, [])
        # 路 1 水位晚到，一行到达即吐出整批，无需后续数据行
        emitted = stream.feed(b"W 1 10\n")
        self.assertEqual(
            [e[1] for e in emitted],
            [["final", 1, 0, 100],
             ["final", 2, 1, 200],
             ["final", 3, 0, 300]])
        self.assertTrue(all(off == emitted[0][0] for off, _ in emitted))
        # 之后再喂空数据不会有变化
        self.assertEqual(stream.feed(b""), [])

    def test_watermark_monotonic_no_regression(self):
        stream = WatermarkStream()
        stream.feed(b"E 0 5 1\nE 1 5 2\n")
        stream.feed(b"W 0 6\nW 1 6\n")
        self.assertEqual(len(stream.events), 2)
        # 回退水位不得影响已兑现事件，也不得改变当前水位
        stream.feed(b"W 0 1\nW 1 1\n")
        self.assertEqual(stream.watermarks, (6, 6))
        stream.feed(b"E 0 7 3\nE 1 7 4\n")
        self.assertEqual(stream.feed(b"W 0 7\nW 1 7\n"), [])  # 7 不严格大于 7
        emitted = stream.feed(b"W 0 8\nW 1 8\n")
        self.assertEqual(
            [e[1] for e in emitted],
            [["final", 7, 0, 3], ["final", 7, 1, 4]])

    def test_finish_without_trailing_newline(self):
        stream = WatermarkStream()
        emitted = stream.feed(b"E 0 1 9\nE 1 2 8\nW 0 5\nW 1 5")
        self.assertEqual(emitted, [])                    # 末行无换行，未解析
        tail = stream.finish()
        self.assertEqual(
            [e[1] for e in tail],
            [["final", 1, 0, 9], ["final", 2, 1, 8]])
        self.assertEqual(stream.finish(), [])            # 幂等
        # 带正常换行时 finish 无额外事件
        s2 = WatermarkStream()
        s2.feed(b"E 0 1 9\nE 1 2 8\nW 0 5\nW 1 5\n")
        self.assertEqual(s2.finish(), [])

    def test_crlf_tolerated(self):
        stream = WatermarkStream()
        emitted = stream.feed(
            b"E 0 1 9\r\nE 1 2 8\r\nW 0 5\r\nW 1 5\r\n")
        self.assertEqual(
            [e[1] for e in emitted],
            [["final", 1, 0, 9], ["final", 2, 1, 8]])

    def test_malformed_line_raises(self):
        stream = WatermarkStream()
        with self.assertRaises(ValueError):
            stream.feed(b"X 1 2\n")

    def test_empty_lines_ignored(self):
        stream = WatermarkStream()
        emitted = stream.feed(
            b"\nE 0 1 9\n\nE 1 2 8\nW 0 5\n\nW 1 5\n\n")
        self.assertEqual(
            [e[1] for e in emitted],
            [["final", 1, 0, 9], ["final", 2, 1, 8]])


class GeneratorCrossCheckTests(unittest.TestCase):
    """多组 (records, seed) 与生成器自带标准结果一致，且分块不变。"""

    def test_various_params(self):
        for n in (1, 2, 3, 8, 16):
            for seed in (0, 1, 17, 99, 2026):
                with self.subTest(n=n, seed=seed):
                    pack = P26.watermarks(random.Random(seed), n)
                    data = bytes(pack.data)
                    self.assertEqual(process(data), pack.events)
                    got, stream = feed_in_chunks(data, [3, 5, 7, 11])
                    self.assertEqual(got, pack.events)
                    self.assertEqual(len(stream.events), 3 * n)
                    # 偏移始终是某条完整记录行结束的流位置
                    line_ends = set()
                    pos = 0
                    for line in data.split(b"\n"):
                        if line:
                            pos += len(line) + 1
                            line_ends.add(pos)
                    self.assertTrue(
                        all(off in line_ends for off, _ in pack.events))


if __name__ == "__main__":
    unittest.main(verbosity=2)
