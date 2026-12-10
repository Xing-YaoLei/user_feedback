"""AI-013 本地测试入口:两个独立 CPU 进程经 Gloo 通信,校验 rank 0 输出与完整参考逐项相同。

用法: <python3.11> run_tests.py
"""

import json
import os
import socket
import sys
import tempfile

import torch.multiprocessing as mp

import fixture
import solution

CONFIGS = [
    (False, False, 13),  # 随题样例
    (False, False, 0),
    (True, False, 7),
    (False, True, 7),
    (True, True, 0),
    (True, True, 1),
    (True, True, 42),
    (True, True, 123),
    (True, True, 999),
    (True, True, 20261211),
]

MAX_BYTES = 3072


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def run_case(a, b, seed):
    with tempfile.TemporaryDirectory() as td:
        result_path = os.path.join(td, "rank0.json")
        mp.spawn(
            solution.worker,
            args=(2, a, b, seed, free_port(), result_path),
            nprocs=2,
            join=True,
        )
        with open(result_path) as fh:
            got = json.load(fh)
    expected = fixture.reference(fixture.make(a, b, seed))
    ok = got["output"] == expected and got["payload_bytes"] <= MAX_BYTES
    return ok, got, expected


def main():
    all_ok = True
    for a, b, seed in CONFIGS:
        ok, got, expected = run_case(a, b, seed)
        all_ok &= ok
        status = "PASS" if ok else "FAIL"
        print(
            f"[{status}] make({a}, {b}, {seed}): "
            f"项数={len(got['output'])} 负载={got['payload_bytes']}B/<={MAX_BYTES}B"
        )
        if not ok:
            print("  期望:", expected)
            print("  实际:", got["output"])
    print("全部通过" if all_ok else "存在失败用例")
    sys.exit(0 if all_ok else 1)


if __name__ == "__main__":
    main()
